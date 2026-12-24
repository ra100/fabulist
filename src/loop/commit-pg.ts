/**
 * Delta commit. See DESIGN.md §4 step 9.
 *
 * The only place chronicle state is written. Keeping it in one transaction means
 * a half-applied delta cannot leave the graph describing a story the prose does
 * not tell.
 *
 * ## The transaction is the whole point, and it constrains how this is written
 *
 * `Db.tx` hands out a single checked-out client, and every statement in the
 * transaction has to go through *that* client. A store built over the pool would
 * silently run its writes on other connections — outside the transaction — so a
 * rollback would leave some of the delta applied. That is not a hypothetical
 * risk: `pool.query` is documented to hand each call whichever connection is
 * free.
 *
 * So `commitDelta` builds a second `World` bound to the transaction client and
 * does all its work through that. The stores accept `Queryable` precisely so this
 * is possible without a parallel "…InTransaction" variant of every method.
 *
 * ## Why the writes stay sequential
 *
 * Everything here is sequential `await`s rather than `Promise.all`, and that is
 * deliberate twice over. A single Postgres connection processes one statement at
 * a time, so parallelising against it buys nothing; and the operations are
 * genuinely ordered — a vow break reads the sheet it is about to write, salience
 * decay must precede the bump, and `sceneAdvance` must be last.
 */
import { randomUUID } from 'node:crypto';
import type { Delta, EntityId, StoryEvent, Turn, Visibility } from '../domain/types.ts';
import { summarizeDelta } from '../domain/turn-summary.ts';
import { ACTIVE_THREAD_BUDGET, mergeOpenThread } from '../domain/thread-policy.ts';
import type { Db } from '../db/pg.ts';
import { World } from '../store/index-pg.ts';
import { conditionWrites, mergeUpsert, playerDestination } from './delta-apply.ts';
import { storyLayout } from './history-pg.ts';
import { agentDelta, spawnUpserts } from './roles-pg.ts';
import { carryAuthorisedVowBreaks, legacySteeredThread, STEER_BUMP } from './validate.ts';
import type { ValidationResult } from './validate-pg.ts';

export interface CommitResult {
  events: StoryEvent[];
  touchedIds: EntityId[];
  brokenVows: Array<{ entityId: EntityId; vowId: string; text: string }>;
  newThreadIds: string[];
  factIds: string[];
}

export interface CommitTurnInput {
  rawInput: string;
  intent: Turn['intent'];
  delta: Delta;
  bookProse: string;
  meta: Turn['meta'];
  threadId?: string | null;
  origin?: string;
}

export interface CommitTurnResult {
  commit: CommitResult;
  turn: Turn;
}

async function applyDelta(
  world: World,
  delta: Delta,
  scene: number,
  turn: number,
  visibility: Visibility,
): Promise<CommitResult> {
  const result: CommitResult = { events: [], touchedIds: [], brokenVows: [], newThreadIds: [], factIds: [] };
  const touched = new Set<EntityId>();

  for (const u of delta.entityUpserts) {
    await world.graph.upsert(mergeUpsert(await world.graph.get(u.id), u, scene), 'chronicle');
    touched.add(u.id);
  }

  for (const ev of delta.events) {
    const stored = await world.chronicle.addEvent({
      scene,
      turn,
      text: ev.text,
      participants: ev.participants,
      locationId: ev.locationId,
      significance: ev.significance,
      visibility,
      fromConsequenceId: null,
    });
    result.events.push(stored);
    for (const p of ev.participants) touched.add(p);
    if (ev.locationId) touched.add(ev.locationId);
  }

  for (const a of delta.edgeAsserts) {
    await world.graph.assertEdge(a, scene, 'chronicle', `scene:${scene}`);
    touched.add(a.subject);
    touched.add(a.object);
  }

  for (const r of delta.edgeRetires) {
    await world.graph.retireEdge(r.subject, r.predicate, r.object, scene);
    touched.add(r.subject);
    touched.add(r.object);
  }

  const session = await world.session.get();
  const destination = playerDestination(delta, session);
  for (const c of conditionWrites(delta, session)) {
    await world.cast.updateCondition(c.entityId, c.patch);
    touched.add(c.entityId);
  }
  // The scene follows the player. Everything downstream (the location card, who is
  // on stage, on-enter consequences) reads the session, not the sheet.
  if (destination) {
    await world.session.set({ currentLocationId: destination });
    touched.add(destination);
  }

  for (const r of delta.relationshipUpdates) {
    await world.cast.adjustRelationship(r.fromId, r.toId, {
      trust: r.trustDelta,
      affection: r.affectionDelta,
      respect: r.respectDelta,
      note: r.note,
    });
    touched.add(r.fromId);
    touched.add(r.toId);
  }

  for (const f of delta.factsLearned) {
    const fact = await world.chronicle.addFact(f.text, scene);
    result.factIds.push(fact.id);
    for (const id of f.knownBy) await world.chronicle.setKnowledge(fact.id, id, 'knows', scene);
    for (const id of f.suspectedBy) await world.chronicle.setKnowledge(fact.id, id, 'suspects', scene);
  }

  for (const t of delta.threadUpdates) {
    const cur = t.id ? await world.threads.get(t.id) : undefined;
    if (t.id && cur) {
      await world.threads.update(t.id, {
        title: t.title ?? cur.title,
        stakes: t.stakes ?? cur.stakes,
        tension: cur.tension + (t.tensionDelta ?? 0),
        parties: t.parties ?? cur.parties,
        resolutions: t.resolutions ?? cur.resolutions,
        status: t.status ?? cur.status,
      });
    } else if (t.title) {
      const duplicate = await world.threads.findOpenByTitle(t.title);
      if (duplicate) {
        await world.threads.update(duplicate.id, mergeOpenThread(duplicate, t));
      } else if (
        (t.status ?? 'open') === 'open' &&
        (await world.threads.open(ACTIVE_THREAD_BUDGET)).length < ACTIVE_THREAD_BUDGET
      ) {
        const created = await world.threads.create({
          title: t.title,
          stakes: t.stakes ?? '',
          tension: Math.max(0, Math.min(1, 0.4 + (t.tensionDelta ?? 0))),
          parties: t.parties ?? [],
          resolutions: t.resolutions?.length ? t.resolutions : ['unresolved', 'escalates', 'fades'],
          status: 'open',
          createdScene: scene,
        });
        result.newThreadIds.push(created.id);
      }
    }
  }

  for (const v of delta.vowBreaks) {
    const vow = await world.cast.breakVow(v.entityId, v.vowId, scene);
    if (!vow) continue;
    result.brokenVows.push({ entityId: v.entityId, vowId: v.vowId, text: vow.text });
    const name = (await world.graph.get(v.entityId))?.name ?? v.entityId;
    const thread = await world.threads.create({
      title: `${name} broke a vow: ${vow.text}`,
      stakes: 'who they are now, and who learns of it',
      tension: 0.9,
      parties: [v.entityId],
      resolutions: ['penance', 'concealment', 'a second break', 'exposure'],
      status: 'open',
      createdScene: scene,
    });
    result.newThreadIds.push(thread.id);
    await world.chronicle.addDivergence(scene, 'vow-break', `${name} broke "${vow.text}"`, '', turn);
  }

  await world.graph.decaySalience(0.04);
  await world.graph.bumpSalience([...touched], 0.4);
  result.touchedIds = [...touched];
  return result;
}

/**
 * Applies a delta atomically.
 *
 * Takes the pool (`Db`) rather than a `World`, because it needs to *start* a
 * transaction — a `World` holds a `Queryable`, which may already be a transaction
 * client and cannot begin another. The world to write to is identified by story
 * id, and rebuilt over the transaction client inside.
 */
export async function commitDelta(
  db: Db,
  world: World,
  delta: Delta,
  visibility: Visibility = 'onscreen',
): Promise<CommitResult> {
  return db.tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [world.storyId]);
    // Same story, same canon sources, but every statement now rides the
    // transaction. See the header for why this is not optional.
    const w = new World({
      db: client,
      storyId: world.storyId,
      sources: world.sources,
      imagesDir: world.illustrations.imagesDir,
      crypto: world.crypto,
    });
    const session = await w.session.get();
    const result = await applyDelta(w, delta, session.scene, session.turn, visibility);
    if (delta.sceneAdvance) {
      await w.session.set({ scene: session.scene + 1, turn: 0 });
      await w.chronicle.upsertScene(session.scene + 1, { locationId: (await w.session.get()).currentLocationId }, `raw:${session.scene + 1}`);
      await w.directives.expire(session.scene + 1);
    }
    return result;
  });
}

/**
 * Commits the authoritative prose record and every state change from it as one
 * story-serialised transaction.
 */
export async function commitTurn(db: Db, world: World, input: CommitTurnInput): Promise<CommitTurnResult> {
  return db.tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [world.storyId]);
    const w = new World({
      db: client,
      storyId: world.storyId,
      sources: world.sources,
      imagesDir: world.illustrations.imagesDir,
      crypto: world.crypto,
    });
    return commitTurnOn(w, input);
  });
}

/** `commitTurn`'s body, for a caller already holding the story lock on a transaction world. */
async function commitTurnOn(w: World, input: CommitTurnInput): Promise<CommitTurnResult> {
  // A baseline before the first turn gives rewindBefore something to restore for it.
  if (!(await w.history.recent(1)).length) await w.history.capture(undefined, 'story:start');
  const session = await w.session.get();
  const layout = await storyLayout(w);
  const previous = layout.turns.at(-1)?.source;
  const activeScene = layout.turns.at(-1)?.scene ?? layout.currentScene;
  const advancingFromEmptyScene = previous && session.scene > activeScene;
  const scene = advancingFromEmptyScene ? previous.scene + 1 : (previous?.scene ?? session.scene);
  const turnNo = advancingFromEmptyScene ? 1 : (previous?.turn ?? session.turn) + 1;
  const commit = await applyDelta(w, input.delta, scene, turnNo, 'onscreen');
  const turn = await w.chronicle.addTurn({
    scene,
    turn: turnNo,
    rawInput: input.rawInput,
    intent: input.intent,
    delta: input.delta,
    bookProse: input.bookProse,
    pinned: false,
    meta: { ...input.meta, summary: summarizeDelta(input.delta) },
  });
  if (input.threadId) await w.threads.adjustTension(input.threadId, STEER_BUMP);
  if (input.delta.sceneAdvance) {
    await w.session.set({ scene: activeScene + 1, turn: 0 });
    await w.chronicle.upsertScene(activeScene + 1, { locationId: (await w.session.get()).currentLocationId }, `raw:${scene + 1}`);
    await w.directives.expire(activeScene + 1);
  } else {
    await w.session.set({ turn: turnNo });
  }
  await w.history.capture(turn.id, input.origin ?? 'turn:server');
  return { commit, turn };
}

export type RecommitResult =
  | { kind: 'narrated'; commit: CommitResult; turn: Turn; delta: Delta; validation: ValidationResult }
  | { kind: 'blocked'; validation: ValidationResult };

/** Re-commits the latest turn with new prose and an agent delta, as if rolled back one turn and committed again. */
export async function recommitTurn(
  db: Db,
  world: World,
  turnId: string,
  bookProse: string,
  agentWorld: unknown,
): Promise<RecommitResult> {
  const rejected: { validation?: ValidationResult } = {};
  try {
    return await db.tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [world.storyId]);
      const w = new World({
        db: client,
        storyId: world.storyId,
        sources: world.sources,
        imagesDir: world.illustrations.imagesDir,
        crypto: world.crypto,
      });
      const old = await w.chronicle.getTurn(turnId);
      if (!old) throw new Error(`replace_turn_prose: no turn ${turnId}`);
      // Read before the rewind deletes the turn's checkpoint.
      const legacy = old.meta.threadId === undefined ? ((await w.history.checkpointForTurn(turnId))?.state.tables.threads ?? []) : null;
      await w.history.rewindBefore(turnId);
      const threadId = legacy
        ? legacySteeredThread(old, legacy, new Map((await w.threads.all()).map((t) => [t.id, t.tension])))
        : (old.meta.threadId ?? null);
      // Validated after the rewind so ids only the replaced delta introduced do not count as known.
      const { delta, validation } = await agentDelta(
        w,
        agentWorld,
        bookProse,
        await spawnUpserts(w, old.meta.referee?.spawn ?? []),
      );
      if (!validation.ok) {
        rejected.validation = validation;
        throw new Error('delta failed validation');
      }
      carryAuthorisedVowBreaks(old, delta);
      const { commit, turn } = await commitTurnOn(w, {
        rawInput: old.rawInput,
        intent: old.intent,
        delta,
        bookProse,
        meta: old.meta,
        threadId,
        origin: 'turn:agent',
      });
      if (old.pinned) await w.chronicle.setPinned(turn.id, true);
      return { kind: 'narrated' as const, commit, turn, delta, validation };
    });
  } catch (error) {
    if (rejected.validation) return { kind: 'blocked', validation: rejected.validation };
    throw error;
  }
}

/** Used by the consequence tick to record something that happened offscreen. */
export async function commitOffscreenEvent(
  world: World,
  text: string,
  actorId: EntityId,
  visibility: Visibility,
  consequenceId: string,
  significance = 0.5,
): Promise<StoryEvent> {
  const session = await world.session.get();
  return world.chronicle.addEvent({
    id: `ev:${randomUUID()}`,
    scene: session.scene,
    turn: session.turn,
    text,
    participants: [actorId],
    locationId: null,
    significance,
    visibility,
    fromConsequenceId: consequenceId,
  });
}
