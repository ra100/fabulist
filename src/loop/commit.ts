/**
 * Delta commit. See DESIGN.md §4 step 9.
 *
 * The only place chronicle state is written. Keeping it in one transaction means
 * a half-applied delta cannot leave the graph describing a story the prose does
 * not tell.
 */
import { randomUUID } from 'node:crypto';
import type { Delta, EntityId, StoryEvent, Turn, Visibility } from '../domain/types.ts';
import { summarizeDelta } from '../domain/turn-summary.ts';
import { ACTIVE_THREAD_BUDGET, mergeOpenThread } from '../domain/thread-policy.ts';
import { tx } from '../db/db.ts';
import type { World } from '../store/index.ts';
import { conditionWrites, mergeUpsert, playerDestination } from './delta-apply.ts';
import { storyLayout } from './history.ts';
import { agentDelta, spawnUpserts } from './roles.ts';
import { carryAuthorisedVowBreaks, legacySteeredThread, STEER_BUMP, type ValidationResult } from './validate.ts';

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

function applyDelta(
  world: World,
  delta: Delta,
  scene: number,
  turn: number,
  visibility: Visibility,
): CommitResult {
  const result: CommitResult = { events: [], touchedIds: [], brokenVows: [], newThreadIds: [], factIds: [] };
  const touched = new Set<EntityId>();

  for (const u of delta.entityUpserts) {
    world.graph.upsert(mergeUpsert(world.graph.get(u.id), u, scene), 'chronicle');
    touched.add(u.id);
  }

    for (const ev of delta.events) {
      const stored = world.chronicle.addEvent({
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
      world.graph.assertEdge(a, scene, 'chronicle', `scene:${scene}`);
      touched.add(a.subject);
      touched.add(a.object);
    }

    for (const r of delta.edgeRetires) {
      world.graph.retireEdge(r.subject, r.predicate, r.object, scene);
      touched.add(r.subject);
      touched.add(r.object);
    }

    const session = world.session.get();
    const destination = playerDestination(delta, session);
    for (const c of conditionWrites(delta, session)) {
      world.cast.updateCondition(c.entityId, c.patch);
      touched.add(c.entityId);
    }
    // The scene follows the player. Everything downstream (the location card, who is
    // on stage, on-enter consequences) reads the session, not the sheet.
    if (destination) {
      world.session.set({ currentLocationId: destination });
      touched.add(destination);
    }

    for (const r of delta.relationshipUpdates) {
      world.cast.adjustRelationship(r.fromId, r.toId, {
        trust: r.trustDelta,
        affection: r.affectionDelta,
        respect: r.respectDelta,
        note: r.note,
      });
      touched.add(r.fromId);
      touched.add(r.toId);
    }

    // Facts default to being known only by the characters the prose showed
    // learning them. Anyone else has to find out through transmission.
    for (const f of delta.factsLearned) {
      const fact = world.chronicle.addFact(f.text, scene);
      result.factIds.push(fact.id);
      for (const id of f.knownBy) world.chronicle.setKnowledge(fact.id, id, 'knows', scene);
      for (const id of f.suspectedBy) world.chronicle.setKnowledge(fact.id, id, 'suspects', scene);
    }

    for (const t of delta.threadUpdates) {
      const cur = t.id ? world.threads.get(t.id) : undefined;
      if (cur && t.id) {
        world.threads.update(t.id, {
          title: t.title ?? cur.title,
          stakes: t.stakes ?? cur.stakes,
          tension: cur.tension + (t.tensionDelta ?? 0),
          parties: t.parties ?? cur.parties,
          resolutions: t.resolutions ?? cur.resolutions,
          status: t.status ?? cur.status,
        });
      } else if (t.title) {
        const duplicate = world.threads.findOpenByTitle(t.title);
        if (duplicate) {
          world.threads.update(duplicate.id, mergeOpenThread(duplicate, t));
        } else if (
          (t.status ?? 'open') === 'open' &&
          world.threads.open(ACTIVE_THREAD_BUDGET).length < ACTIVE_THREAD_BUDGET
        ) {
          const created = world.threads.create({
            title: t.title,
            stakes: t.stakes ?? '',
            tension: Math.max(0, Math.min(1, 0.4 + (t.tensionDelta ?? 0))),
            parties: t.parties ?? [],
            // Never one resolution: a single path is a plot, which breaks on deviation.
            resolutions: t.resolutions?.length ? t.resolutions : ['unresolved', 'escalates', 'fades'],
            status: 'open',
            createdScene: scene,
          });
          result.newThreadIds.push(created.id);
        }
      }
    }

    // A broken vow is the most consequential thing that can happen to a sheet:
    // it spawns a thread and becomes a divergence, because the fallout is the story.
    for (const v of delta.vowBreaks) {
      const vow = world.cast.breakVow(v.entityId, v.vowId, scene);
      if (!vow) continue;
      result.brokenVows.push({ entityId: v.entityId, vowId: v.vowId, text: vow.text });
      const name = world.graph.get(v.entityId)?.name ?? v.entityId;
      const thread = world.threads.create({
        title: `${name} broke a vow: ${vow.text}`,
        stakes: 'who they are now, and who learns of it',
        tension: 0.9,
        parties: [v.entityId],
        resolutions: ['penance', 'concealment', 'a second break', 'exposure'],
        status: 'open',
        createdScene: scene,
      });
      result.newThreadIds.push(thread.id);
      world.chronicle.addDivergence(scene, 'vow-break', `${name} broke "${vow.text}"`, '', turn);
    }

    // Salience: everything cools, then what this turn touched gets hot again.
    world.graph.decaySalience(0.04);
    world.graph.bumpSalience([...touched], 0.4);
    result.touchedIds = [...touched];

  return result;
}

export function commitDelta(world: World, delta: Delta, visibility: Visibility = 'onscreen'): CommitResult {
  return tx(world.db, () => {
    const session = world.session.get();
    const result = applyDelta(world, delta, session.scene, session.turn, visibility);
    if (delta.sceneAdvance) {
      world.session.set({ scene: session.scene + 1, turn: 0 });
      world.chronicle.upsertScene(session.scene + 1, { locationId: world.session.get().currentLocationId }, `raw:${session.scene + 1}`);
      world.directives.expire(session.scene + 1);
    }
    return result;
  });
}

/** Commits prose, its delta, session state, and its exact rollback checkpoint atomically. */
export function commitTurn(world: World, input: CommitTurnInput): CommitTurnResult {
  return tx(world.db, () => {
    // A baseline before the first turn gives rewindBefore something to restore for it.
    if (!world.history.recent(1).length) world.history.capture(undefined, 'story:start');
    const session = world.session.get();
    const layout = storyLayout(world);
    const previous = layout.turns.at(-1)?.source;
    const activeScene = layout.turns.at(-1)?.scene ?? layout.currentScene;
    const advancingFromEmptyScene = previous && session.scene > activeScene;
    const scene = advancingFromEmptyScene ? previous.scene + 1 : (previous?.scene ?? session.scene);
    const turnNo = advancingFromEmptyScene ? 1 : (previous?.turn ?? session.turn) + 1;
    const commit = applyDelta(world, input.delta, scene, turnNo, 'onscreen');
    const turn = world.chronicle.addTurn({
      scene,
      turn: turnNo,
      rawInput: input.rawInput,
      intent: input.intent,
      delta: input.delta,
      bookProse: input.bookProse,
      pinned: false,
      meta: { ...input.meta, summary: summarizeDelta(input.delta) },
    });
    if (input.threadId) world.threads.adjustTension(input.threadId, STEER_BUMP);
    if (input.delta.sceneAdvance) {
      world.session.set({ scene: activeScene + 1, turn: 0 });
      world.chronicle.upsertScene(activeScene + 1, { locationId: world.session.get().currentLocationId }, `raw:${scene + 1}`);
      world.directives.expire(activeScene + 1);
    } else {
      world.session.set({ turn: turnNo });
    }
    world.history.capture(turn.id, input.origin ?? 'turn:server');
    return { commit, turn };
  });
}

export type RecommitResult =
  | { kind: 'narrated'; commit: CommitResult; turn: Turn; delta: Delta; validation: ValidationResult }
  | { kind: 'blocked'; validation: ValidationResult };

/** Re-commits the latest turn with new prose and an agent delta, as if rolled back one turn and committed again. */
export function recommitTurn(world: World, turnId: string, bookProse: string, agentWorld: unknown): RecommitResult {
  const rejected: { validation?: ValidationResult } = {};
  try {
    return tx(world.db, () => {
      const old = world.chronicle.getTurn(turnId);
      if (!old) throw new Error(`replace_turn_prose: no turn ${turnId}`);
      // Read before the rewind deletes the turn's checkpoint.
      const legacy = old.meta.threadId === undefined ? (world.history.checkpointForTurn(turnId)?.state.tables.threads ?? []) : null;
      world.history.rewindBefore(turnId);
      const threadId = legacy
        ? legacySteeredThread(old, legacy, new Map(world.threads.all().map((t) => [t.id, t.tension])))
        : (old.meta.threadId ?? null);
      // Validated after the rewind so ids only the replaced delta introduced do not count as known.
      const { delta, validation } = agentDelta(
        world,
        agentWorld,
        bookProse,
        spawnUpserts(world, old.meta.referee?.spawn ?? []),
      );
      if (!validation.ok) {
        rejected.validation = validation;
        throw new Error('delta failed validation');
      }
      carryAuthorisedVowBreaks(old, delta);
      const { commit, turn } = commitTurn(world, {
        rawInput: old.rawInput,
        intent: old.intent,
        delta,
        bookProse,
        meta: old.meta,
        threadId,
        origin: 'turn:agent',
      });
      if (old.pinned) world.chronicle.setPinned(turn.id, true);
      return { kind: 'narrated' as const, commit, turn, delta, validation };
    });
  } catch (error) {
    if (rejected.validation) return { kind: 'blocked', validation: rejected.validation };
    throw error;
  }
}

/** Used by the consequence tick to record something that happened offscreen. */
export function commitOffscreenEvent(
  world: World,
  text: string,
  actorId: EntityId,
  visibility: Visibility,
  consequenceId: string,
  significance = 0.5,
): StoryEvent {
  const session = world.session.get();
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
