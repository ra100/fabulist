/**
 * MCP tool implementations. See `.design/MCP-CONNECTOR.md`.
 *
 * Pure functions over `World`/`Engine` — no MCP SDK types here, no HTTP. This
 * mirrors the existing separation `src/server/api.ts` already draws between
 * routes and the store/engine they call: the transport (`src/mcp/server.ts`)
 * wraps these, it does not contain them, so the same logic is trivially
 * testable without spinning up a protocol server (see `test/mcp-tools.test.ts`).
 *
 * Deliberately thin. `list_worlds`/`get_state`/`get_cast`/etc. are each a
 * couple of lines over a store method that already exists; the interesting
 * behaviour is `proposeTurn`/`resolveInterrupt`/`commitNarration`, which
 * drive the engine's `narrateExternally` split (`src/loop/engine.ts`) rather
 * than reimplementing any part of the turn loop here.
 */
import type { Engine } from '../loop/engine-pg.ts';
import { narratorSystem } from '../loop/roles-pg.ts';
import { recordAuthoringCheckpoint, regenerateProseWithCheckpoint, splitSceneAtTurn, storyLayout } from '../loop/history-pg.ts';
import { forkStory, rollback, type ForkOptions } from '../loop/branch-pg.ts';
import { exportMarkdown, exportPlainText } from '../loop/export-pg.ts';
import { applyDirectiveRecalc, tickConsequences, worldTick } from '../consequence/propagate-pg.ts';
import type { IllustrationService } from '../illustration/service-pg.ts';
import { NoImageProviderError } from '../illustration/service-pg.ts';
import { assignPlayerCharacter, proposeOpening, type ApplyCustomResult } from '../setup/apply-pg.ts';
import {
  assertIngestBudgetFor,
  limitsFromWire,
  type SetupService,
  type IngestJobResult,
  type PreviewResult,
} from '../setup/service-pg.ts';
import type { CharacterSketch, IngestPlan } from '../setup/planner.ts';
import type { WikiCandidate } from '../setup/directory.ts';
import type { DepthMode } from '../ingest/depth-pg.ts';
import { slugId } from '../ingest/parse.ts';
import { knobsBodySchema } from '../server/contracts.ts';
import { parseBody } from '../server/http.ts';
import type { Job } from '../setup/jobs.ts';
import { World, getWorldBySlug, listWorlds, setStorySources } from '../store/index-pg.ts';
import { assertWorldAccess, worldsVisibleTo } from '../store/access-pg.ts';
import type { Db } from '../db/pg.ts';
import { createStory, getStory, listStories, listStoriesForUserWithPrivateValues } from '../store/world-pg.ts';
import { assertPrivateStoryCreationReady } from '../store/private-story-migration-pg.ts';
import type { SessionUser } from '../auth/config.ts';
import type { Directive, FactKnowledge, StyleContract, Knobs, VisualStyle, EntityId, EntityType, Trigger, Visibility } from '../domain/types.ts';
import { commitNarration, playTurn, recommitNarration } from '../application/play-pg.ts';
import { appliedCounts, buildGuide, upkeepFor } from './upkeep.ts';
import type { ImageProvider } from '../providers/image.ts';
import type { Registry } from '../providers/provider.ts';
import { usageForUser } from '../store/usage-pg.ts';

export interface McpToolContext {
  /**
   * Resolves fresh per call, exactly like every route in `api-pg.ts` does — a
   * story selection must take effect on the next call, not after a restart. Async
   * now, because resolving a story reads `story_sources` to learn which canon
   * worlds it composes.
   */
  world: () => Promise<World>;
  /** The pool: needed for transactions (fork, commit) and cross-story queries. */
  db: Db;
  /**
   * Who this connection authenticated as, mapped from the verified bearer
   * token's subject (`src/mcp/auth.ts`). Non-null whenever `/mcp` is mounted
   * at all, because the route refuses unauthenticated requests before any tool
   * runs — but typed nullable so a test or an embedded caller can build a
   * context with no identity and get the legacy shared-story behaviour.
   *
   * This is what makes an MCP-created book *belong* to somebody: `world()`
   * above resolves through `CurrentStory.worldFor(user)`, the same per-user
   * resolution every REST route already used, and the story-writing tools
   * stamp `owner_user_id` with this id. Before it existed the token's verified
   * `sub` was computed in `handleMcpRequest` and then discarded, so every
   * story an MCP client created was unowned and invisible to the web UI's
   * own per-user list.
   */
  user?: SessionUser | null;
  /**
   * Sets which of this user's stories subsequent `world()` calls resolve to,
   * for the lifetime of this tool context. Provided by the `/mcp` route, which
   * builds one context per request and threads the selection through the
   * connection rather than through the process-wide `CurrentStory` pointer.
   * Absent in the login-off/legacy shape, where `switch_story` falls back to
   * that pointer.
   */
  selectStory?: (storyId: string) => void;
  engine: Engine;
  /** Undefined on a server built with `setup` disabled — see `requireSetup`'s REST-side equivalent in `src/server/api.ts`. */
  setup?: SetupService;
  /** Undefined on a server built with no image provider configured — see `requireIllustrations`'s REST-side equivalent in `src/server/api.ts`. */
  illustrations?: IllustrationService;
  dataRoot: string;
  /**
   * Spends one call from this connection's paid-call budget, throwing when it is
   * empty; every tool that reaches a model, an image provider or a wiki calls it
   * first. `/mcp` always sets it, as a no-op for login-off and administrators
   * (see `RateLimiter`); absent — a test or an embedded caller — is unmetered.
   */
  chargePaidCall?: () => void;
  /** The prose-lint blocklist the gate enforces, for `get_guide`; absent means none. */
  lintBlocklist?: () => string[];
  /** This connection's text providers (own key, shared server, or mock); absent uses the engine's. */
  providers?: (storyId?: string) => Promise<Registry>;
  /** This connection's own image provider, or null to use the server profile; absent always uses the server's. */
  imageProvider?: () => Promise<ImageProvider | null>;
}

export async function requestRegistry(ctx: McpToolContext, world: World): Promise<Registry> {
  return ctx.providers ? ctx.providers(world.storyId) : ctx.engine.registry;
}

/** Per request, so upkeep follows the caller's key, lock state and the sharing toggle. */
export const upkeepOf = async (ctx: McpToolContext) => upkeepFor(ctx.providers ? await ctx.providers() : ctx.engine.registry);

const VISUAL_STYLES: VisualStyle[] = ['realistic', 'drawing', 'sketch', 'draft', 'animation'];
function parseVisualStyle(v: unknown): VisualStyle | undefined {
  return typeof v === 'string' && (VISUAL_STYLES as string[]).includes(v) ? (v as VisualStyle) : undefined;
}

// -------------------------------------------------------------- read tools

export async function listWorldsTool(ctx: McpToolContext) {
  const world = await ctx.world();
  const reading = new Set(world.sources.map((src) => src.worldId));
  // Filtered by visibility, exactly as `GET /api/worlds` is.
  //
  // This listed every world unconditionally, which made `/mcp` a way around the
  // permission model: a private world the web UI correctly hides was readable here,
  // and its existence and title are the leak the filter exists to prevent. Found while
  // chasing a different problem — the operator noticed MCP and the web UI showing
  // different world lists, which is exactly the shape a bypass takes.
  const visible = new Map((await worldsVisibleTo(ctx.db, ctx.user)).map((v) => [v.worldId, v]));
  return {
    worlds: (await listWorlds(ctx.db))
      .filter((w) => visible.has(w.id))
      .map((w) => ({ ...w, reading: reading.has(w.id), role: visible.get(w.id)?.role ?? null })),
  };
}

/**
 * `set_story_sources`. The MCP counterpart of `PUT /api/story/sources`, and the
 * replacement for `switch_world`.
 *
 * `switch_world` moved a process-wide `CurrentWorld` pointer, so one client
 * switching worlds changed what every other connection read on its next call.
 * There is no such pointer now: a story records which canon worlds it composes, so
 * this sets *this story's* sources and is invisible to everyone else.
 *
 * It also takes a list rather than one slug, which is how a crossover is
 * assembled — "Harry Potter plus Middle-earth" is two sources in precedence
 * order, not a switch between them.
 */
export async function setStorySourcesTool(ctx: McpToolContext, args: { slugs: string[] }) {
  if (!Array.isArray(args.slugs) || !args.slugs.length) {
    throw new Error('set_story_sources: slugs must be a non-empty array of world slugs, in precedence order');
  }
  const world = await ctx.world();
  const ids: number[] = [];
  for (const slug of args.slugs) {
    const found = await getWorldBySlug(ctx.db, slug);
    if (!found) throw new Error(`set_story_sources: no world "${slug}"`);
    // The same check `PUT /api/story/sources` makes. Without it this tool could attach
    // a private world to a story and read its canon through the overlay — the read
    // itself is legitimate once a story sources a world, so the permission has to be
    // enforced here, at the point the source is added.
    await assertWorldAccess(ctx.db, ctx.user, found.id, 'reader');
    ids.push(found.id);
  }
  await setStorySources(ctx.db, world.storyId, ids);
  const refreshed = await World.forStory(ctx.db, world.storyId, undefined, world.crypto);
  return { storyId: world.storyId, sources: refreshed.sources };
}

/**
 * `list_stories`. Mirrors `GET /api/stories` exactly, ownership included: an
 * identified caller sees only the books they own, never the whole file's list,
 * because that list is other users' story titles and existence.
 */
export async function listStoriesTool(ctx: McpToolContext) {
  const world = await ctx.world();
  const stories = ctx.user
    ? await listStoriesForUserWithPrivateValues(ctx.db, ctx.user.id, world.crypto ?? { keyForStory: () => null })
    : await listStories(ctx.db);
  return {
    stories: stories.map((st) => ({ ...st, current: st.id === world.storyId })),
  };
}

/**
 * The one ownership rule, shared by every MCP tool that names a story
 * explicitly, and identical to `ownsStoryOrRespond` on the REST side: a story
 * is yours only if you own it. An unowned import must be assigned through the
 * administrator claim flow; it is never "owned by everyone".
 */
async function assertOwned(db: Db, storyId: string, user: SessionUser | null | undefined, tool: string): Promise<void> {
  const story = await getStory(db, storyId);
  if (!story) throw new Error(`${tool}: no story ${storyId}`);
  if (user && story.ownerUserId !== user.id) {
    throw new Error(
      story.ownerUserId === null
        ? `${tool}: story ${storyId} is unowned and must be assigned by an administrator`
        : `${tool}: story ${storyId} belongs to another user`,
    );
  }
}

/**
 * `create_story`. The MCP-side counterpart of `POST /api/stories` — a fresh,
 * non-overlapping story sharing only this world's canon. Does not switch to
 * it, matching the REST route's own documented behaviour: the caller decides
 * whether to open it immediately (`switch_story`) or leave the current story
 * as it is.
 *
 * Ownership matches the REST route: when an authenticated user is present in
 * this tool context, the new story is attributed to them. Login-off/dev-token
 * mode still leaves `owner_user_id` null, preserving the single-user legacy
 * shape where ownership is intentionally not enforced.
 */
export async function createStoryTool(ctx: McpToolContext, args: { title?: string }) {
  const world = await ctx.world();
  if (ctx.user) await assertPrivateStoryCreationReady(ctx.db, ctx.user.id);
  const story = await createStory(world.db, {
    title: args.title?.trim() ?? '',
    ...(ctx.user ? { ownerUserId: ctx.user.id } : {}),
  });
  // Scene 1 comes with the story now — see `createStory`, which opens it for
  // every creation path rather than leaving each one to remember.
  return { story, upkeep: await upkeepOf(ctx) };
}

/**
 * `fork_story`. The MCP-side counterpart of `POST /api/stories/fork`: omit
 * `atScene` for a fresh copy sharing canon only, pass it to copy that
 * story's own chronicle up to that scene boundary first (a "branch from
 * here" / "continue from an earlier point"). `fromStoryId` defaults to
 * whichever story is current in the open world.
 */
export async function forkStoryTool(
  ctx: McpToolContext,
  args: { fromStoryId?: string; title?: string; atScene?: number },
) {
  const world = await ctx.world();
  if (ctx.user) await assertPrivateStoryCreationReady(ctx.db, ctx.user.id);
  const sourceId = args.fromStoryId || world.storyId;
  // The *source* must be readable by this caller: forking someone else's book
  // would hand over every scene of it under a story the forker now owns, the
  // same leak `assertOwned` prevents on the REST side. The fork itself is
  // always attributed to the caller, never to the source's owner.
  await assertOwned(ctx.db, sourceId, ctx.user, 'fork_story');
  const opts: ForkOptions = { fromStoryId: sourceId };
  if (args.title !== undefined) opts.title = args.title;
  if (args.atScene !== undefined) opts.atScene = args.atScene;
  if (ctx.user) opts.ownerUserId = ctx.user.id;
  return forkStory(ctx.db, world, opts);
}

/**
 * `rollback`. The MCP-side counterpart of `POST /api/rollback` — the
 * connector needs this more than the browser does, since a model that has
 * just written a bad turn otherwise has no way to take it back at all.
 * Always acts on whichever story `await ctx.world()` currently resolves to.
 *
 * `mode` defaults to `'fork'`, same as the REST route, for the same reason
 * (GAPS.md 3.6: the discarded tail survives as a sibling book rather than
 * being deleted). When it produces a new story: an identified caller with a
 * per-connection `selectStory` gets that connection alone moved onto it
 * (mirroring `switchStoryTool`'s own reasoning — the shared, server-wide
 * `CurrentStory` pointer must never be dragged by one caller's rollback);
 * the login-off/legacy path switches that shared pointer instead, since
 * there is only one reader by definition.
 */
export async function rollbackTool(
  ctx: McpToolContext,
  args: { scene?: number; chapter?: number; turnId?: string; mode?: 'fork' | 'destructive' },
) {
  const world = await ctx.world();
  await assertOwned(ctx.db, world.storyId, ctx.user, 'rollback');
  if ((args.mode ?? 'fork') === 'fork' && ctx.user) {
    await assertPrivateStoryCreationReady(ctx.db, ctx.user.id);
  }
  const result = await rollback(ctx.db, world, {
    ...(args.scene === undefined ? {} : { toScene: args.scene }),
    ...(args.chapter === undefined ? {} : { toChapter: args.chapter }),
    ...(args.turnId === undefined ? {} : { turnId: args.turnId }),
    ...(args.mode === undefined ? {} : { mode: args.mode }),
    ...(ctx.user ? { ownerUserId: ctx.user.id } : {}),
  });
  // A fork moves *this connection* onto the new story, never anyone else. There is
  // no server-wide pointer left to drag, which is what the login-off branch used
  // to do — the hazard is now unrepresentable rather than merely avoided.
  if (result.mode === 'fork' && result.story) ctx.selectStory?.(result.story.id);
  return result;
}

/** Creates a durable scene boundary before an eligible committed turn. */
export async function splitSceneTool(ctx: McpToolContext, args: { turnId: string }) {
  const world = await ctx.world();
  await assertOwned(ctx.db, world.storyId, ctx.user, 'split_scene');
  const split = await splitSceneAtTurn(world, args.turnId);
  const { target, ...boundary } = split;
  return {
    ...boundary,
    startsAtTurnId: target.turnId,
    scene: target.scene,
    chapter: target.chapter,
    startsScene: target.startsScene,
  };
}

/**
 * `switch_story`. Points this connection at one of the caller's stories.
 *
 * Per connection, always. The SQLite version had two paths: an identified caller
 * got a per-connection selection, and the login-off case mutated a process-wide
 * `CurrentStory` pointer "since there is only one reader by definition" — which
 * stopped being true the moment the same database served more than one client.
 * That pointer is gone, so there is one path and it cannot affect anyone else.
 */
export async function switchStoryTool(ctx: McpToolContext, args: { id: string }) {
  await assertOwned(ctx.db, args.id, ctx.user, 'switch_story');
  if (!ctx.selectStory) {
    throw new Error('switch_story: this connection cannot select a story (no selection hook was provided)');
  }
  ctx.selectStory(args.id);
  // Touched so the *next* connection with no explicit selection resolves here too,
  // which is what "most recently played" means for a returning client.
  await ctx.db.query(`UPDATE stories SET last_played_at = now() WHERE id = $1`, [args.id]);
  return { current: args.id, scope: 'this connection' as const, upkeep: await upkeepOf(ctx) };
}

export async function getStateTool(ctx: McpToolContext) {
  const world = await ctx.world();
  const session = await world.session.get();
  const hasPlayer = !!(await world.cast.player());
  return {
    session,
    // The distinction a caller cannot otherwise draw: a world can be full of
    // canon and still have no protagonist, which is what a freshly created or
    // freshly ingested book looks like. Without this the only symptom is that
    // turns read oddly, with nothing saying why.
    hasPlayer,
    ...(hasPlayer ? {} : { nextStep: 'This book has no protagonist yet. Call list_characters, then start_story.' }),
    counts: await world.graph.counts(),
    pendingConsequences: (await world.consequences.pending()).length,
    hiddenFired: await world.consequences.hiddenFiredCount(),
    usage: await world.chronicle.usageTotals(),
    myUsage: ctx.user ? await usageForUser(ctx.db, ctx.user.id, 30) : null,
    upkeep: await upkeepOf(ctx),
    recentHistory: await world.history.recent(),
  };
}

/** `get_guide`. The turn loop, writing contract, validation behaviour and, for agent upkeep, the world checklist. */
export async function getGuideTool(ctx: McpToolContext) {
  const world = await ctx.world();
  const session = await world.session.get();
  return buildGuide({
    upkeep: await upkeepOf(ctx),
    writingRules: narratorSystem(session.style, false),
    style: session.style,
    knobs: session.knobs,
    anchors: (await world.chronicle.anchors()).map(({ text, note }) => ({ text, note })),
    blocklist: ctx.lintBlocklist?.() ?? [],
  });
}

export async function getCastTool(ctx: McpToolContext, args: { name?: string }) {
  const world = await ctx.world();
  if (args.name) {
    const entity = await world.graph.resolveName(args.name);
    if (!entity) return { sheet: null, entity: null };
    return { entity, sheet: (await world.cast.get(entity.id)) ?? null };
  }
  // Entities for the whole cast in one batch, not one query per sheet.
  const sheets = await world.cast.list();
  const entities = await world.graph.getMany(sheets.map((sh) => sh.entityId));
  return {
    cast: sheets.map((sheet) => ({ sheet, entity: entities.get(sheet.entityId) ?? null })),
  };
}

export async function getEntityTool(ctx: McpToolContext, args: { id?: string; name?: string }) {
  const world = await ctx.world();
  const entity = args.id
    ? await world.graph.get(args.id)
    : args.name
      ? await world.graph.resolveName(args.name)
      : undefined;
  if (!entity) return { entity: null };
  // The sheet and the neighbourhood overlap through the pool; the neighbours'
  // own entities then come back in one batch rather than one query each.
  const [sheet, neighbours] = await Promise.all([world.cast.get(entity.id), world.graph.neighbours(entity.id)]);
  const others = await world.graph.getMany(neighbours.map((n) => n.otherId));
  return {
    entity,
    sheet: sheet ?? null,
    neighbours: neighbours.map((n) => ({ edge: n.edge, other: others.get(n.otherId) ?? null })),
  };
}

export async function searchEntitiesTool(ctx: McpToolContext, args: { query: string; limit?: number }) {
  const world = await ctx.world();
  return { entities: await world.graph.search(args.query, args.limit ?? 20) };
}

// ---------------------------------------------------------- manual state edits

const ENTITY_TYPES: Record<string, EntityType> = {
  character: 'Character',
  location: 'Location',
  faction: 'Faction',
  item: 'Item',
  concept: 'Concept',
  event: 'Event',
};

function manualEntityType(type: string): EntityType {
  const parsed = ENTITY_TYPES[type.toLowerCase()];
  if (!parsed) throw new Error(`upsert_entity: unsupported type ${type}`);
  return parsed;
}

async function entityReference(world: World, value: string, tool: string): Promise<EntityId> {
  const exact = await world.graph.get(value);
  if (exact) return exact.id;
  const matches = (await world.graph.search(value, 100)).filter(
    (entity) => entity.name.toLowerCase() === value.trim().toLowerCase(),
  );
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) throw new Error(`${tool}: ${JSON.stringify(value)} is ambiguous; use an entity id`);
  throw new Error(`${tool}: no entity ${JSON.stringify(value)}`);
}

/** Create or copy-on-write update an entity in the active story with manual provenance. */
export async function upsertEntityTool(
  ctx: McpToolContext,
  args: { id?: string; type: string; name: string; attributes?: Record<string, unknown>; summary?: string },
) {
  const world = await ctx.world();
  const type = manualEntityType(args.type);
  const name = args.name.trim();
  if (!name) throw new Error('upsert_entity: name is required');
  const id = args.id?.trim() || slugId(type, name);
  const previous = await world.graph.get(id);
  const session = await world.session.get();
  await world.graph.upsert(
    {
      id,
      type,
      name,
      summary: args.summary?.trim() ?? previous?.summary ?? '',
      props: { ...(previous?.props ?? {}), ...(args.attributes ?? {}) },
      provenance: 'manual',
      confidence: 1,
      salience: previous?.salience ?? 0.5,
      depthLevel: previous?.depthLevel ?? 0,
      createdScene: previous?.createdScene ?? session.scene,
    },
    'chronicle',
  );
  return { id, created: !previous, entity: (await world.graph.get(id))! };
}

/** Assert a live story-scoped edge; IDs or unambiguous exact names are accepted. */
export async function upsertEdgeTool(
  ctx: McpToolContext,
  args: { from: string; relation: string; to: string; attributes?: Record<string, unknown> },
) {
  const world = await ctx.world();
  const relation = args.relation.trim();
  if (!relation) throw new Error('upsert_edge: relation is required');
  const subject = await entityReference(world, args.from, 'upsert_edge.from');
  const object = await entityReference(world, args.to, 'upsert_edge.to');
  const before = (await world.graph.edgesFrom(subject)).find(
    (edge) => edge.predicate === relation && edge.object === object,
  );
  const weight = typeof args.attributes?.weight === 'number' ? args.attributes.weight : undefined;
  const evidence = typeof args.attributes?.note === 'string' ? args.attributes.note : undefined;
  const session = await world.session.get();
  await world.graph.assertEdge(
    { subject, predicate: relation, object, weight, evidence },
    session.scene,
    'chronicle',
    'manual',
  );
  const edge = (await world.graph.edgesFrom(subject)).find(
    (candidate) => candidate.predicate === relation && candidate.object === object,
  );
  return { from: subject, relation, to: object, created: !before, edge };
}

/** Retire an edge rather than deleting it, preserving its history. */
export async function removeEdgeTool(ctx: McpToolContext, args: { from: string; relation: string; to: string }) {
  const world = await ctx.world();
  const subject = await entityReference(world, args.from, 'remove_edge.from');
  const object = await entityReference(world, args.to, 'remove_edge.to');
  const session = await world.session.get();
  return { removed: await world.graph.retireEdge(subject, args.relation.trim(), object, session.scene) };
}

/** Set the current scene location to an existing Location entity. */
export async function setCurrentLocationTool(ctx: McpToolContext, args: { entityId?: string; name?: string }) {
  const world = await ctx.world();
  const ref = args.entityId ?? args.name;
  if (!ref) throw new Error('set_current_location: entityId or name is required');
  const id = await entityReference(world, ref, 'set_current_location');
  const entity = (await world.graph.get(id))!;
  if (entity.type !== 'Location') throw new Error(`set_current_location: ${id} is a ${entity.type}, not a Location`);
  const session = await world.session.set({ currentLocationId: id });
  await world.chronicle.upsertScene(session.scene, { locationId: id });
  return { currentLocationId: id, scene: session.scene };
}

export async function getThreadsTool(ctx: McpToolContext) {
  const world = await ctx.world();
  return { threads: await world.threads.all() };
}

export async function getFactsTool(ctx: McpToolContext, args: { limit?: number }) {
  const world = await ctx.world();
  const facts = await world.chronicle.facts(args.limit ?? 200);
  const knowers = new Map<string, FactKnowledge[]>();
  for (const f of facts) knowers.set(f.id, await world.chronicle.knowersOf(f.id));
  const names = await world.graph.getMany([...knowers.values()].flat().map((k) => k.entityId));
  return {
    facts: facts.map((f) => ({
      ...f,
      knowers: (knowers.get(f.id) ?? []).map((k) => ({
        entityId: k.entityId,
        name: names.get(k.entityId)?.name ?? k.entityId,
        level: k.level,
      })),
    })),
  };
}

export async function getBookTool(ctx: McpToolContext, args: { limit?: number }) {
  const world = await ctx.world();
  return { turns: await world.chronicle.turns({ limit: args.limit ?? 50 }) };
}

// ---------------------------------------------- starting a story after ingest

/**
 * `list_characters`. The MCP-side counterpart of `GET /api/setup/characters`
 * — candidate protagonists for `start_story`, ranked by connectedness (the
 * same "who matters most in this corner of the world" signal the REST route
 * uses), each flagged with whether it already has vows a player would
 * inherit. A world just ingested (like this one, right after a wiki crawl)
 * has entities but no protagonist yet — this is how a calling model finds
 * out who is available to *become* one, before calling `start_story`.
 */
export async function listCharactersTool(ctx: McpToolContext) {
  const world = await ctx.world();
  // Three batched reads rather than two queries per candidate, matching the REST
  // route this mirrors.
  const listed = await world.graph.list({ type: 'Character', limit: 60 });
  const ids = listed.map((e) => e.id);
  const [sheets, degrees] = await Promise.all([world.cast.getManyOrBlank(ids), world.graph.neighboursMany(ids)]);
  const characters = listed
    .map((e) => ({
      id: e.id,
      name: e.name,
      summary: e.summary,
      salience: e.salience,
      hasVows: (sheets.get(e.id)?.contract.vows.length ?? 0) > 0,
      connections: (degrees.get(e.id) ?? []).length,
    }))
    .sort((a, b) => b.connections - a.connections);
  return { characters };
}

/**
 * `start_story`. The MCP-side counterpart of `POST /api/setup/player` —
 * sets (or replaces) the protagonist of the current story and proposes an
 * opening line to play from. This is the tool that actually gets a freshly
 * ingested world (entities and edges, no player, no opening) into a playable
 * state; without it, `list_characters` can only look, never act.
 *
 * `existing` names one of `list_characters`' results to adopt as-is; leave
 * it unset (with `name`/`role`) to place an original character instead — see
 * `assignPlayerCharacter`'s own doc comment for exactly how each is built.
 * `setup` is optional on `McpToolContext` for the same reason `currentWorld`/
 * `currentStory` are (see `requireSetup`'s REST-side equivalent).
 */
export async function startStoryTool(
  ctx: McpToolContext,
  args: {
    existing?: string;
    name?: string;
    role?: string;
    goals?: string[];
    vows?: Array<{ text: string; rank: number }>;
  },
) {
  if (!ctx.setup) {
    throw new Error(
      'start_story: this server has no setup service enabled (a single fixed world was configured at startup)',
    );
  }
  const world = await ctx.world();
  const assigned = await assignPlayerCharacter(world, {
    existing: args.existing ?? null,
    name: args.name ?? '',
    role: args.role ?? '',
    goals: args.goals ?? [],
    vows: args.vows ?? [],
  });
  return {
    ...assigned,
    upkeep: await upkeepOf(ctx),
    opening: await proposeOpening(world),
    nextStep: assigned.playerCharacterId
      ? 'The book is playable now. Offer the opening to the player, then take their first turn with propose_turn.'
      : 'No protagonist could be placed — the world may have no characters yet. Ingest canon first, or pass name/role to place an original.',
  };
}

// ---------------------------------------------------------- the turn tools

const WRITE_THEN_COMMIT =
  'Write the prose from narratorSystemPrompt + sceneFrame, then call commit_narration with it and this resumeToken. Nothing is saved until you do.';

/**
 * `propose_turn`. Runs classify/integrity/referee/direct exactly as a normal
 * turn would (`Engine.takeTurn`), then always stops before this engine's own
 * Narrator role — `narrateExternally: true` is not optional here, it is the
 * entire point of this tool: the calling model (Claude, ChatGPT, whatever
 * else is on the other end of the MCP connection) writes the prose from the
 * returned frame, and this server's own configured provider is never billed
 * for it. See `.design/MCP-CONNECTOR.md` §3, "mode (b)".
 *
 * Three possible shapes come back, matching three `TurnOutcome` kinds:
 * `awaiting-narration` (write the prose, then call `commit_narration`),
 * `interrupted` (the integrity gate stopped it; call `resolve_interrupt`),
 * `answered` (a meta-query; nothing to narrate, nothing pending).
 * `blocked` cannot happen here — that only comes from extract/validate,
 * which never run before Narrate — so it is not part of this return type.
 */
export async function proposeTurnTool(ctx: McpToolContext, args: { text: string; actorId?: string }) {
  ctx.chargePaidCall?.();
  // `world` is passed explicitly rather than left to `Engine`'s own getter:
  // that getter is the process-wide shared pointer, so without this an
  // identified caller's turn would be gated and committed against whichever
  // story happened to be current server-wide instead of their own.
  const world = await ctx.world();
  const providers = await requestRegistry(ctx, world);
  const upkeep = upkeepFor(providers);
  const outcome = await ctx.engine.takeTurn(args.text, {
    narrateExternally: true,
    world,
    providers,
    ...(args.actorId ? { actorId: args.actorId } : {}),
  });

  if (outcome.kind === 'awaiting-narration') {
    return {
      status: 'awaiting-narration' as const,
      upkeep,
      // Stated in the payload, not only in the tool description and the server
      // instructions: a client that ignored both still gets told, at the exact
      // moment it matters, that stopping here throws the turn away.
      nextStep: WRITE_THEN_COMMIT,
      resumeToken: outcome.resumeToken,
      narratorSystemPrompt: outcome.system,
      sceneFrame: outcome.user,
      maxTokens: outcome.maxTokens,
    };
  }
  if (outcome.kind === 'interrupted') {
    return {
      status: 'interrupted' as const,
      upkeep,
      nextStep:
        'Show the player these options and call resolve_interrupt with the one they pick and this originalText. Do not call commit_narration — no turn is pending.',
      message: outcome.interrupt.message,
      distance: outcome.distance,
      reasoning: outcome.reasoning,
      options: outcome.interrupt.options,
      // The client needs the original text back to resolve this — see
      // `resolveInterruptTool` — and an MCP tool call carries no session of
      // its own to remember it for them (unlike the web UI's own React state).
      originalText: args.text,
    };
  }
  if (outcome.kind === 'answered') {
    return {
      status: 'answered' as const,
      upkeep,
      nextStep:
        'This was a question about the world or an instruction about the story, not an action. Relay the text; there is nothing to narrate or commit.',
      text: outcome.text,
    };
  }
  // 'blocked' — unreachable from takeTurn before Narrate, kept for
  // exhaustiveness so a future TurnOutcome addition fails here loudly
  // instead of falling through silently.
  throw new Error(`propose_turn: unexpected outcome kind ${(outcome as { kind: string }).kind}`);
}

/** Event ids an agent can cite as add_consequence's causeEventId. */
function eventRefs(events: Array<{ id: string; text: string }>) {
  return events.map(({ id, text }) => ({ id, text }));
}

/**
 * `commit_narration`. Resumes a `propose_turn` that returned
 * `awaiting-narration`, given the prose the calling model wrote from the
 * returned frame. See `Engine.commitExternalNarration` for what actually
 * runs (prose gate, extract, validate, commit — the same steps a normal
 * turn runs after its own Narrator role, shared code either way).
 */
export async function commitNarrationTool(
  ctx: McpToolContext,
  args: { resumeToken: string; prose: string; world?: unknown },
) {
  ctx.chargePaidCall?.();
  // Same reason as `proposeTurnTool`: the pending turn belongs to this user's
  // story, and `commitExternalNarration` refuses a story mismatch — which,
  // resolved through the shared pointer, is what any other reader's switch
  // would have looked like.
  const world = await ctx.world();
  // One resolution: a second could see another key state and apply a world the first said to ignore.
  const providers = await requestRegistry(ctx, world);
  const upkeep = upkeepFor(providers);
  const agentWorld = upkeep === 'agent' ? args.world : undefined;
  const warning =
    upkeep === 'agent' && args.world === undefined
      ? 'upkeep is "agent" but no world was given, so only the mock extractor’s placeholder event was recorded. Pass world on every commit (see get_guide).'
      : upkeep === 'server' && args.world !== undefined
        ? 'upkeep is "server": the server extracted this turn from your prose and ignored world.'
        : undefined;
  const { outcome, seeded, tick } = await commitNarration(ctx.db, ctx.engine, world, args.resumeToken, args.prose, agentWorld, providers);
  if (outcome.kind === 'narrated') {
    return {
      status: 'narrated' as const,
      nextStep:
        'Committed. Show the prose to the player and take the next turn with propose_turn, or close_scene at a scene break.',
      upkeep,
      turnId: outcome.turn.id,
      prose: outcome.prose,
      eventsRecorded: outcome.commit.events.length,
      events: eventRefs(outcome.commit.events),
      brokenVows: outcome.commit.brokenVows,
      newThreads: outcome.commit.newThreadIds,
      applied: appliedCounts(outcome.delta),
      dropped: agentWorld === undefined ? [] : outcome.validation.issues.filter((i) => i.repaired),
      consequencesSeeded: seeded,
      consequencesFired: tick?.fired.length ?? 0,
      ...(warning ? { warning } : {}),
    };
  }
  if (outcome.kind === 'blocked') {
    // extract/validate rejected the delta the prose implied.
    return {
      status: 'blocked' as const,
      nextStep:
        'Nothing was committed. Fix what the issues name (the prose, or the world you passed), then call commit_narration again with the same resumeToken.',
      upkeep,
      reason: outcome.reason,
      issues: outcome.validation.issues.filter((i) => !i.repaired),
    };
  }
  // 'interrupted'/'answered'/'awaiting-narration' are all unreachable here:
  // this resumes a pipeline that already passed every gate before Narrate
  // (that is what recorded the pending state in the first place), and
  // `finishTurn` — what actually runs from here — only ever returns
  // 'narrated' or 'blocked'. Kept explicit rather than cast away, so a
  // future change to `TurnOutcome` fails this file's typecheck instead of
  // silently mismatching at runtime.
  throw new Error(
    `commit_narration: unexpected outcome kind ${outcome.kind} — this should be unreachable post-narrate`,
  );
}

/**
 * `resolve_interrupt`. The web UI resolves an interrupt by re-submitting the
 * same raw input with `overrideIntegrity: true` (see `web/src/App.tsx`) —
 * there is no server-side "pending interrupt" row to look up, the browser's
 * own React state already holds the original text. An MCP tool call has no
 * equivalent session, so the client (the calling model) has to hand the
 * original text back explicitly; `propose_turn`'s `interrupted` response
 * includes it in `originalText` for exactly this reason.
 *
 * `revise` and `switch-character` never reach the engine at all — same as
 * the web UI, both mean "nothing was written, try different input," which
 * this tool reports directly rather than resubmitting anything.
 */
export async function resolveInterruptTool(
  ctx: McpToolContext,
  args: {
    originalText: string;
    effect: 'override' | 'establish-break' | 'revise' | 'switch-character';
    actorId?: string;
  },
) {
  ctx.chargePaidCall?.();
  if (args.effect === 'revise' || args.effect === 'switch-character') {
    return { status: 'nothing-written' as const, hint: 'try a different action, or a different character' };
  }
  // Both 'override' and 'establish-break' proceed identically at the engine
  // level (see engine.ts's own comment on `overrideIntegrity`) — the
  // distinction is authorial intent the divergence ledger records, not a
  // different code path.
  const world = await ctx.world();
  const providers = await requestRegistry(ctx, world);
  const upkeep = upkeepFor(providers);
  const outcome = await ctx.engine.takeTurn(args.originalText, {
    narrateExternally: true,
    overrideIntegrity: true,
    world,
    providers,
    ...(args.actorId ? { actorId: args.actorId } : {}),
  });
  if (outcome.kind === 'awaiting-narration') {
    return {
      status: 'awaiting-narration' as const,
      upkeep,
      nextStep: WRITE_THEN_COMMIT,
      resumeToken: outcome.resumeToken,
      narratorSystemPrompt: outcome.system,
      sceneFrame: outcome.user,
      maxTokens: outcome.maxTokens,
    };
  }
  if (outcome.kind === 'answered') return { status: 'answered' as const, text: outcome.text };
  // An override cannot interrupt again — the gate that would have is exactly
  // what overrideIntegrity bypasses — so 'interrupted' here would mean the
  // engine's own invariant broke, not a normal outcome to report gracefully.
  throw new Error(`resolve_interrupt: unexpected outcome kind ${(outcome as { kind: string }).kind} after override`);
}

// -------------------------------------------- other turn/session write tools

/**
 * `play`. The MCP-side counterpart of `POST /api/play` — the *server*-
 * narrated alternative to `propose_turn`/`commit_narration`: this server's
 * own configured Narrator provider writes the prose (billed to whatever
 * profile is configured here, not the calling model), and the finished turn
 * comes back in one call. Exists alongside the split flow for a caller that
 * would rather not implement two round trips, or whose own model should not
 * be the one writing this world's prose style.
 */
export async function playTool(ctx: McpToolContext, args: { input: string; overrideIntegrity?: boolean }) {
  ctx.chargePaidCall?.();
  const world = await ctx.world();
  return playTurn(ctx.db, ctx.engine, world, args.input, {
    overrideIntegrity: args.overrideIntegrity,
    providers: await requestRegistry(ctx, world),
  });
}

/** `pin_turn`. The MCP-side counterpart of `POST /api/turn/:id/pin` \u2014 a pinned turn's prose survives `regenerate_turn`/compaction untouched. */
export async function pinTurnTool(ctx: McpToolContext, args: { id: string; pinned?: boolean }) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    await transactionWorld.chronicle.setPinned(args.id, args.pinned !== false);
    return transactionWorld.chronicle.getTurn(args.id);
  });
}

/**
 * `regenerate_turn`. The MCP-side counterpart of `POST /api/turn/:id/regenerate`
 * \u2014 re-renders one turn's prose in place; nothing about what happened changes,
 * only how it reads (DESIGN \u00a77.2's "prose is a view of state"). Throws on a
 * pinned turn rather than silently no-opping.
 */
export async function regenerateTurnTool(ctx: McpToolContext, args: { id: string; note?: string }) {
  ctx.chargePaidCall?.();
  const world = await ctx.world();
  return regenerateProseWithCheckpoint(ctx.db, world, ctx.engine, args.id, {
    ...(args.note?.trim() ? { note: args.note.trim() } : {}),
    providers: await requestRegistry(ctx, world),
  });
}

/** Author-controlled exact prose replacement; with agent upkeep and `world`, re-applies the turn's delta too. */
export async function replaceTurnProseTool(
  ctx: McpToolContext,
  args: { id: string; prose: string; stateMode?: 'preserve'; world?: unknown },
) {
  const world = await ctx.world();
  if (!args.prose.trim()) throw new Error('replace_turn_prose: prose is required');
  if (args.stateMode && args.stateMode !== 'preserve')
    throw new Error('replace_turn_prose: only stateMode "preserve" is supported');
  const providers = await requestRegistry(ctx, world);
  const upkeep = upkeepFor(providers);
  if (upkeep === 'agent' && args.world !== undefined) {
    const { outcome: result, seeded, tick } = await recommitNarration(ctx.db, ctx.engine, world, args.id, args.prose, args.world, providers);
    if (result.kind === 'blocked') {
      return {
        status: 'blocked' as const,
        upkeep,
        nextStep: 'Nothing was changed. Fix what the issues name, then call replace_turn_prose again.',
        issues: result.validation.issues.filter((i) => !i.repaired),
      };
    }
    return {
      status: 'replaced' as const,
      stateMode: 'reapplied' as const,
      upkeep,
      replacedTurnId: args.id,
      turn: result.turn,
      applied: appliedCounts(result.delta),
      dropped: result.validation.issues.filter((i) => i.repaired),
      events: eventRefs(result.commit.events),
      brokenVows: result.commit.brokenVows,
      newThreads: result.commit.newThreadIds,
      consequencesSeeded: seeded,
      consequencesFired: tick?.fired.length ?? 0,
    };
  }
  if (!(await world.chronicle.replaceProse(args.id, args.prose)))
    throw new Error(`replace_turn_prose: no turn ${args.id}`);
  const warning =
    upkeep === 'agent'
      ? 'The turn’s recorded world delta was kept and may no longer match this prose; pass world to re-apply it.'
      : args.world !== undefined
        ? 'upkeep is "server": world was ignored and the recorded delta was kept.'
        : undefined;
  return {
    status: 'replaced' as const,
    stateMode: 'preserve' as const,
    upkeep,
    turn: (await world.chronicle.getTurn(args.id))!,
    ...(warning ? { warning } : {}),
  };
}

/**
 * `update_sheet`. The MCP-side counterpart of `PUT /api/sheet/:id` \u2014 edits a
 * character's identity/contract/voice/condition/locks. `appearance` never
 * touches `referenceImagePath`/`seed` through this general editor (those two
 * fields are written exactly once, by `generate_portrait` on success) \u2014 same
 * strip the REST route applies, so an edit to the description text cannot
 * accidentally invalidate a reference that took a real provider call to produce.
 */
export async function updateSheetTool(
  ctx: McpToolContext,
  args: {
    id: string;
    identity?: Record<string, unknown>;
    contract?: Record<string, unknown>;
    voice?: Record<string, unknown>;
    condition?: Record<string, unknown>;
    appearance?: Record<string, unknown>;
    locks?: string[];
  },
) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    const entity = await transactionWorld.graph.get(args.id);
    if (!entity) throw new Error(`update_sheet: no entity ${args.id}`);
    if (entity.type !== 'Character') throw new Error(`update_sheet: ${args.id} is not a character`);
    const existing = await transactionWorld.cast.getOrBlank(args.id);
    await transactionWorld.cast.put({
      ...existing,
      identity: (args.identity as unknown as typeof existing.identity) ?? existing.identity,
      contract: (args.contract as unknown as typeof existing.contract) ?? existing.contract,
      voice: (args.voice as unknown as typeof existing.voice) ?? existing.voice,
      condition: (args.condition as unknown as typeof existing.condition) ?? existing.condition,
      appearance: args.appearance
        ? { ...existing.appearance, ...args.appearance, referenceImagePath: existing.appearance.referenceImagePath, seed: existing.appearance.seed }
        : existing.appearance,
      locks: args.locks ?? existing.locks,
    });
    return transactionWorld.cast.get(args.id);
  });
}

/** `lock_sheet_field`. The MCP-side counterpart of `POST /api/sheet/:id/lock` \u2014 marks (or unmarks) one field path as author-locked, exempt from future auto-drift. */
export async function lockSheetFieldTool(ctx: McpToolContext, args: { id: string; path: string; locked?: boolean }) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    if (args.locked === false) await transactionWorld.cast.unlock(args.id, args.path);
    else await transactionWorld.cast.lock(args.id, args.path);
    return transactionWorld.cast.get(args.id);
  });
}

/** `update_thread`. The MCP-side counterpart of `PUT /api/thread/:id` \u2014 edits a narrative thread's tension, status, title, or stakes. */
export async function updateThreadTool(
  ctx: McpToolContext,
  args: { id: string; tension?: number; status?: string; title?: string; stakes?: string },
) {
  const world = await ctx.world();
  const { id, ...patch } = args;
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    await transactionWorld.threads.update(id, patch as never);
    return transactionWorld.threads.get(id);
  });
}

/** `record_fact`. A fact and exactly who knows or suspects it, for corrections between turns. */
export async function recordFactTool(
  ctx: McpToolContext,
  args: { text: string; knownBy?: string[]; suspectedBy?: string[] },
) {
  const text = args.text.trim();
  if (!text) throw new Error('record_fact: text is required');
  const world = await ctx.world();
  return recordAuthoringCheckpoint(
    ctx.db,
    world,
    async (transactionWorld) => {
      const knownBy: EntityId[] = [];
      for (const value of args.knownBy ?? []) knownBy.push(await entityReference(transactionWorld, value, 'record_fact'));
      const suspectedBy: EntityId[] = [];
      for (const value of args.suspectedBy ?? []) suspectedBy.push(await entityReference(transactionWorld, value, 'record_fact'));
      const { scene } = await transactionWorld.session.get();
      const fact = await transactionWorld.chronicle.addFact(text, scene);
      for (const id of knownBy) await transactionWorld.chronicle.setKnowledge(fact.id, id, 'knows', scene);
      for (const id of suspectedBy) await transactionWorld.chronicle.setKnowledge(fact.id, id, 'suspects', scene);
      return { fact, knownBy, suspectedBy };
    },
    'tool:record_fact',
  );
}

/** `open_thread`. Opens a narrative thread the prose set up but no turn recorded. */
export async function openThreadTool(
  ctx: McpToolContext,
  args: { title: string; stakes?: string; parties: string[]; tension?: number; resolutions?: string[] },
) {
  const title = args.title.trim();
  if (!title) throw new Error('open_thread: title is required');
  const world = await ctx.world();
  return recordAuthoringCheckpoint(
    ctx.db,
    world,
    async (transactionWorld) => {
      const parties: EntityId[] = [];
      for (const value of args.parties) parties.push(await entityReference(transactionWorld, value, 'open_thread'));
      return transactionWorld.threads.create({
        title,
        stakes: args.stakes ?? '',
        tension: Math.max(0, Math.min(1, args.tension ?? 0.4)),
        parties,
        resolutions: args.resolutions?.length ? args.resolutions : ['unresolved', 'escalates', 'fades'],
        status: 'open',
        createdScene: (await transactionWorld.session.get()).scene,
      });
    },
    'tool:open_thread',
  );
}

// isReady matches trigger ids exactly, so an unresolved name or foreign fact id would leave the consequence pending forever.
async function consequenceTrigger(world: World, trigger: Trigger): Promise<Trigger> {
  if (trigger.kind === 'on-enter') {
    const locationId = await entityReference(world, trigger.locationId, 'add_consequence');
    const type = (await world.graph.get(locationId))!.type;
    if (type !== 'Location') throw new Error(`add_consequence: ${locationId} is a ${type}, not a Location`);
    return { kind: 'on-enter', locationId };
  }
  if (trigger.kind === 'on-learn') {
    const { rowCount } = await world.db.query(`SELECT 1 FROM facts WHERE story_id = $1 AND id = $2`, [world.storyId, trigger.factId]);
    if (!rowCount) throw new Error(`add_consequence: no fact ${JSON.stringify(trigger.factId)} in this story`);
    return { kind: 'on-learn', entityId: await entityReference(world, trigger.entityId, 'add_consequence'), factId: trigger.factId };
  }
  return trigger;
}

/** `add_consequence`. A reaction the prose sets up that propagation over the graph cannot infer. */
export async function addConsequenceTool(
  ctx: McpToolContext,
  args: { causeEventId: string; actorId: string; action: string; trigger: Trigger; visibility: Visibility; significance?: number },
) {
  const action = args.action.trim();
  if (!action) throw new Error('add_consequence: action is required');
  const world = await ctx.world();
  return recordAuthoringCheckpoint(
    ctx.db,
    world,
    async (transactionWorld) => {
      const { rowCount } = await transactionWorld.db.query(`SELECT 1 FROM events WHERE story_id = $1 AND id = $2`, [
        transactionWorld.storyId,
        args.causeEventId,
      ]);
      if (!rowCount) throw new Error(`add_consequence: no event ${JSON.stringify(args.causeEventId)} in this story`);
      const actorId = await entityReference(transactionWorld, args.actorId, 'add_consequence');
      const trigger = await consequenceTrigger(transactionWorld, args.trigger);
      return transactionWorld.consequences.enqueue({
        causeEventId: args.causeEventId,
        trigger,
        actorId,
        action,
        visibility: args.visibility,
        maturity: args.trigger.kind === 'immediate' ? 'ripening' : 'pending',
        depth: 1,
        significance: Math.max(0, Math.min(1, args.significance ?? 0.5)),
        createdScene: (await transactionWorld.session.get()).scene,
      });
    },
    'tool:add_consequence',
  );
}

/**
 * `add_directive`. The MCP-side counterpart of `POST /api/directive` \u2014
 * steers the future (a scene/chapter/campaign-scoped nudge) and reports the
 * recalculation it triggers, because silent recalculation in a system with
 * offscreen machinery is how you stop trusting it (see `applyDirectiveRecalc`).
 */
export async function addDirectiveTool(
  ctx: McpToolContext,
  args: { text: string; scope?: Directive['scope']; strength?: Directive['strength']; lifetimeScenes?: number },
) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    const created = await transactionWorld.directives.create({
      text: args.text,
      scope: args.scope ?? 'chapter',
      strength: args.strength ?? 'push',
      lifetimeScenes: args.lifetimeScenes ?? 5,
      status: 'active',
      createdScene: (await transactionWorld.session.get()).scene,
    });
    const diff = await applyDirectiveRecalc(transactionWorld, created.id, created.text);
    // One read of every thread rather than a lookup per touched id: a story has few
    // enough threads that reading them all is the simpler correct thing.
    const titles = new Map((await transactionWorld.threads.all()).map((t) => [t.id, t.title]));
    return {
      directive: created,
      diff: {
        ...diff,
        raisedThreadTitles: diff.raisedThreads.map((tid) => titles.get(tid) ?? tid),
        loweredThreadTitles: diff.loweredThreads.map((tid) => titles.get(tid) ?? tid),
      },
    };
  });
}

/** `delete_directive`. The MCP-side counterpart of `DELETE /api/directive/:id` \u2014 retires (never hard-deletes) a directive. */
export async function deleteDirectiveTool(ctx: McpToolContext, args: { id: string }) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    await transactionWorld.directives.setStatus(args.id, 'retired');
    return { ok: true };
  });
}

/** `update_style`. The MCP-side counterpart of `PUT /api/style` \u2014 merges a partial patch over the current story's style contract (POV, tense, register, ...). */
export async function updateStyleTool(ctx: McpToolContext, args: Partial<StyleContract>) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    const cur = await transactionWorld.session.get();
    const next = { ...cur.style, ...args };
    await transactionWorld.session.set({ style: next });
    return next;
  });
}

/** `update_knobs`. The MCP-side counterpart of `PUT /api/knobs` \u2014 merges a partial patch over the current story's dials (canon fidelity, danger, pacing, ...). */
export async function updateKnobsTool(ctx: McpToolContext, args: Partial<Knobs>) {
  const world = await ctx.world();
  const patch = parseBody(knobsBodySchema, args);
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    const cur = await transactionWorld.session.get();
    const next = { ...cur.knobs, ...patch };
    await transactionWorld.session.set({ knobs: next });
    return next;
  });
}

/** `add_anchor`. The MCP-side counterpart of `POST /api/anchor` \u2014 records a style-anchor passage (prose the player liked, to steer future generation toward). */
export async function addAnchorTool(ctx: McpToolContext, args: { text: string; note?: string }) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    await transactionWorld.chronicle.addAnchor(args.text, args.note ?? '', (await transactionWorld.session.get()).scene);
    return { ok: true };
  });
}

/**
 * `generate_portrait`. The MCP-side counterpart of `POST /api/illustrate/portrait/:id`
 * \u2014 generates or regenerates a character's portrait; sets `appearance.referenceImagePath`
 * on success. `illustrations` is optional on `McpToolContext` for the same reason
 * `setup`/`currentWorld` are (see `requireIllustrations`'s REST-side equivalent).
 */
export async function generatePortraitTool(ctx: McpToolContext, args: { entityId: string; visualStyle?: string }) {
  ctx.chargePaidCall?.();
  if (!ctx.illustrations) {
    throw new Error('generate_portrait: this server has no image provider configured');
  }
  const style = parseVisualStyle(args.visualStyle);
  try {
    return await ctx.illustrations.illustratePortrait(
      args.entityId,
      style,
      await ctx.world(),
      await ctx.imageProvider?.(),
    );
  } catch (err) {
    if (err instanceof NoImageProviderError) throw new Error('generate_portrait: no image provider configured');
    throw err;
  }
}

/**
 * `generate_scene_illustration`. The MCP-side counterpart of `POST /api/illustrate/scene/:turnId`
 * \u2014 illustrates an already-committed turn, from the cast/location its own delta recorded
 * (never a player-supplied list, so the image depicts what actually happened).
 */
export async function generateSceneIllustrationTool(
  ctx: McpToolContext,
  args: { turnId: string; visualStyle?: string },
) {
  ctx.chargePaidCall?.();
  if (!ctx.illustrations) {
    throw new Error('generate_scene_illustration: this server has no image provider configured');
  }
  const world = await ctx.world();
  const turn = await world.chronicle.getTurn(args.turnId);
  if (!turn) throw new Error(`generate_scene_illustration: no turn ${args.turnId}`);
  const style = parseVisualStyle(args.visualStyle);
  const firstEvent = turn.delta?.events[0];
  const locationId = (firstEvent?.locationId ??
    (await world.session.get()).currentLocationId ??
    null) as EntityId | null;
  const presentIds = (firstEvent?.participants ?? []) as EntityId[];
  try {
    return await ctx.illustrations.illustrateScene(
      args.turnId,
      locationId,
      presentIds,
      turn.bookProse.slice(0, 400),
      style,
      world,
      await ctx.imageProvider?.(),
    );
  } catch (err) {
    if (err instanceof NoImageProviderError)
      throw new Error('generate_scene_illustration: no image provider configured');
    throw err;
  }
}

/**
 * `compose_illustration_prompt`. The MCP-side counterpart of
 * `GET /api/illustrate/{portrait,scene}/.../prompt` — the copy-pasteable
 * fallback `.design/ILLUSTRATIONS.md` §6 requires: composition and
 * generation are deliberately split in `IllustrationService`, and this tool
 * only ever calls `composePortrait`/`composeScene`, never `illustratePortrait`/
 * `illustrateScene` — so it returns a real prompt/negative-prompt pair
 * whether or not an image provider is configured, unlike `generate_portrait`/
 * `generate_scene_illustration` which need one. The one thing this *cannot*
 * fix is illustration being disabled outright (`ctx.illustrations` absent,
 * i.e. no `IllustrationService` wired into this server at all) — that still
 * throws, same as the other two illustration tools, because there is no
 * `composePortrait`/`composeScene` to call without a service instance.
 */
export async function composeIllustrationPromptTool(
  ctx: McpToolContext,
  args:
    | { subject: 'portrait'; entityId: string; visualStyle?: string }
    | { subject: 'scene'; turnId: string; visualStyle?: string },
) {
  if (!ctx.illustrations) {
    throw new Error('compose_illustration_prompt: illustration is not enabled on this server');
  }
  const style = parseVisualStyle(args.visualStyle);
  const note =
    'Copy-pasteable fallback — no provider was called and nothing was generated or stored. Paste prompt/negativePrompt into whatever image tool is available.';
  // This connection's own story, for both subjects: the service's getter is the
  // instance's most recently played story, so composing through it described
  // somebody else's characters and places.
  const world = await ctx.world();
  if (args.subject === 'portrait') {
    const composed = await ctx.illustrations.composePortrait(args.entityId, style, world);
    return { ...composed, note };
  }
  const turn = await world.chronicle.getTurn(args.turnId);
  if (!turn) throw new Error(`compose_illustration_prompt: no turn ${args.turnId}`);
  const firstEvent = turn.delta?.events[0];
  const locationId = (firstEvent?.locationId ??
    (await world.session.get()).currentLocationId ??
    null) as EntityId | null;
  const presentIds = (firstEvent?.participants ?? []) as EntityId[];
  const composed = await ctx.illustrations.composeScene(
    args.turnId,
    locationId,
    presentIds,
    turn.bookProse.slice(0, 400),
    style,
    world,
  );
  return { ...composed, note };
}

/** `delete_illustration`. The MCP-side counterpart of `DELETE /api/illustration/:id`. */
export async function deleteIllustrationTool(ctx: McpToolContext, args: { id: string }) {
  (await ctx.world()).illustrations.delete(args.id);
  return { ok: true };
}

/** `tick`. The MCP-side counterpart of `POST /api/tick` \u2014 advances seeded consequences toward firing and runs whatever else the world clock does per tick. */
export async function tickTool(ctx: McpToolContext) {
  const world = await ctx.world();
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => ({
    tick: await tickConsequences(transactionWorld),
    notes: await worldTick(transactionWorld),
  }));
}

/**
 * `compact`. The MCP-side counterpart of `POST /api/compact` \u2014 summarise one
 * closed scene on demand (pass `scene`), or catch up everything that closed
 * unsummarised (omit it).
 */
export async function compactTool(ctx: McpToolContext, args: { scene?: number; force?: boolean }) {
  ctx.chargePaidCall?.();
  const world = await ctx.world();
  const compactor = ctx.engine.compaction(await requestRegistry(ctx, world));
  if (typeof args.scene === 'number') {
    const summary = await compactor.summariseScene(world, args.scene, args.force === true);
    return { scene: args.scene, summary };
  }
  return compactor.backfill(world, (await world.session.get()).scene);
}

/**
 * `close_scene`. The MCP-side counterpart of `POST /api/scene/close` \u2014 closes
 * the current scene by hand (the CLI's `/scene`). Without this, scene stays 1
 * forever unless the extractor happens to set `sceneAdvance`, and hierarchical
 * compaction never runs.
 */
export async function closeSceneTool(ctx: McpToolContext) {
  ctx.chargePaidCall?.();
  const world = await ctx.world();
  const compactor = ctx.engine.compaction(await requestRegistry(ctx, world));
  return recordAuthoringCheckpoint(ctx.db, world, async (transactionWorld) => {
    const before = await transactionWorld.session.get();
    const closedScene = (await storyLayout(transactionWorld)).turns.at(-1)?.scene ?? before.scene;
    const nowScene = closedScene + 1;
    const result = await compactor.onSceneClosed(transactionWorld, closedScene);
    await transactionWorld.session.set({ scene: nowScene, turn: 0 });
    await transactionWorld.directives.expire(nowScene);
    await transactionWorld.chronicle.upsertScene(nowScene, { chapter: compactor.chapterOf(nowScene) });
    const summary = (await transactionWorld.chronicle.scenes()).find((s) => s.scene === closedScene)?.summary ?? null;
    return {
      closedScene,
      nowScene,
      summary,
      scenesSummarised: result.scenesSummarised,
      chaptersSummarised: result.chaptersSummarised,
    };
  });
}

/**
 * `export_story`. What `branch_story_to_file` was for.
 *
 * That tool forked the *save file* at a scene to a different path on disk, because
 * handing someone a branch meant handing them a file. There are no world files
 * now, so the two things it conflated come apart: branching within a world is
 * `fork_story` (which always did that, and is what a caller almost always wanted),
 * and getting the prose *out* is this — a rendered manuscript rather than a
 * database copy. Taking the data out is `pg_dump`, which is the operator's tool,
 * not a model's.
 */
export async function exportStoryTool(ctx: McpToolContext, args: { format?: 'markdown' | 'text'; title?: string }) {
  const world = await ctx.world();
  const opts = args.title ? { title: args.title } : {};
  const text = args.format === 'text' ? await exportPlainText(world, opts) : await exportMarkdown(world, opts);
  return { format: args.format ?? 'markdown', text };
}

// ---------------------------------------------------- setup wizard write tools

/** `resolve_wiki`. The MCP-side counterpart of `POST /api/setup/resolve` \u2014 resolves free text to candidate wikis. */
export async function resolveWikiTool(ctx: McpToolContext, args: { query: string }) {
  ctx.chargePaidCall?.();
  if (!ctx.setup) throw new Error('resolve_wiki: this server has no setup service enabled');
  return { candidates: await ctx.setup.resolveWiki(args.query.trim()) };
}

/** `plan_world`. The MCP-side counterpart of `POST /api/setup/plan` \u2014 free text plus a resolved wiki (from resolve_wiki) becomes an editable ingest plan. */
export async function planWorldTool(ctx: McpToolContext, args: { wish: string; wiki: WikiCandidate }) {
  ctx.chargePaidCall?.();
  if (!ctx.setup) throw new Error('plan_world: this server has no setup service enabled');
  const world = await ctx.world();
  return ctx.setup.plan(args.wish.trim(), args.wiki, await requestRegistry(ctx, world));
}

/**
 * `preview_ingest`. The MCP-side counterpart of `POST /api/setup/preview` \u2014
 * crawls and reports what an ingest would cost, without writing anything.
 * The returned `previewKey` is what `commit_ingest` needs, so confirming a
 * preview never pays for the crawl twice.
 *
 * `maxPages`/`hops`/`passBMaxPages` override the mode's presets: there is no
 * 3,000-page ceiling any more, and the LLM pass is budgeted separately from
 * the crawl so "read widely, extract relations from the best N" is one call.
 * `"all"` is refused on this path (dump-only) — see `assertBudgetIsServable`.
 */
export async function previewIngestTool(
  ctx: McpToolContext,
  args: {
    baseUrl: string;
    seeds: string[];
    mode?: DepthMode;
    excludeCategories?: string[];
    title?: string;
    maxPages?: number | string;
    hops?: number | string;
    passBMaxPages?: number | string;
  },
) {
  ctx.chargePaidCall?.();
  if (!ctx.setup) throw new Error('preview_ingest: this server has no setup service enabled');
  const limits = limitsFromWire(args);
  assertIngestBudgetFor(ctx.user, args.mode ?? 'mid', limits);
  return ctx.setup.preview(
    args.baseUrl,
    args.seeds,
    args.mode ?? 'mid',
    args.excludeCategories ?? [],
    args.title ?? '',
    undefined,
    limits,
  );
}

/**
 * `discover_world`. The MCP-side counterpart of `POST /api/setup/discover` \u2014
 * same crawl as `preview_ingest`, run as a background job (poll with
 * `get_setup_job`) so a slow mid/deep crawl reports real progress instead of
 * a blind wait. Also refines the character sketch against what the crawl
 * actually found.
 */
export async function discoverWorldTool(
  ctx: McpToolContext,
  args: {
    baseUrl: string;
    seeds: string[];
    mode?: DepthMode;
    character?: CharacterSketch;
    excludeCategories?: string[];
    title?: string;
    maxPages?: number | string;
    hops?: number | string;
    passBMaxPages?: number | string;
  },
): Promise<Job<PreviewResult & { previewKey: string; character: CharacterSketch }>> {
  ctx.chargePaidCall?.();
  if (!ctx.setup) throw new Error('discover_world: this server has no setup service enabled');
  const sketch = args.character ?? { existing: null, name: '', role: '', goals: [], vows: [] };
  const limits = limitsFromWire(args);
  assertIngestBudgetFor(ctx.user, args.mode ?? 'mid', limits);
  const world = await ctx.world();
  return ctx.setup.startDiscover(
    args.baseUrl,
    args.seeds,
    args.mode ?? 'mid',
    sketch,
    args.excludeCategories ?? [],
    args.title ?? '',
    limits,
    ctx.user?.id,
    await requestRegistry(ctx, world),
  );
}

/**
 * `commit_ingest`. The MCP-side counterpart of `POST /api/setup/ingest` \u2014
 * commits a previewed scope (from `preview_ingest`/`discover_world`'s
 * `previewKey`) as a background job (poll with `get_setup_job`). This is the
 * step that actually writes canon.
 */
export async function commitIngestTool(
  ctx: McpToolContext,
  args: { previewKey: string; character?: CharacterSketch; style?: Partial<IngestPlan['style']>; opening?: string },
): Promise<Job<IngestJobResult>> {
  ctx.chargePaidCall?.();
  if (!ctx.setup) throw new Error('commit_ingest: this server has no setup service enabled');
  // Authored into this connection's own story, not the setup service's
  // process-wide one — see `AuthoringTarget` — and refused up front when that
  // story reads a world this user may not write.
  const world = await ctx.world();
  const target = { world, user: ctx.user ?? null, providers: await requestRegistry(ctx, world) };
  await ctx.setup.assertMayAuthor(target);
  return ctx.setup.startIngest(
    args.previewKey,
    {
      character: args.character ?? { existing: null, name: '', role: '', goals: [], vows: [] },
      style: args.style ?? {},
      opening: args.opening ?? '',
    },
    target,
  );
}

/** `create_custom_world`. The MCP-side counterpart of `POST /api/setup/custom` \u2014 builds an authored world from a description, no wiki involved. Runs as a background job (poll with `get_setup_job`). */
export async function createCustomWorldTool(
  ctx: McpToolContext,
  args: { description: string; style?: Partial<IngestPlan['style']> },
): Promise<Job<ApplyCustomResult>> {
  ctx.chargePaidCall?.();
  if (!ctx.setup) throw new Error('create_custom_world: this server has no setup service enabled');
  const world = await ctx.world();
  const target = { world, user: ctx.user ?? null, providers: await requestRegistry(ctx, world) };
  // Before the job, because the job pays for a model call before it writes.
  await ctx.setup.assertMayAuthor(target);
  return ctx.setup.startCustomWorld(args.description.trim(), args.style, target);
}

/** `use_sample_world`. The MCP-side counterpart of `POST /api/setup/sample` \u2014 the built-in example, for trying the engine with no setup at all. */
export async function useSampleWorldTool(ctx: McpToolContext) {
  if (!ctx.setup) throw new Error('use_sample_world: this server has no setup service enabled');
  return ctx.setup.useSample({ world: await ctx.world(), user: ctx.user ?? null });
}

/** `list_world_packs`. The MCP-side counterpart of `GET /api/setup/packs` \u2014 the shipped original worlds and the scenarios each one offers. */
export async function listWorldPacksTool(ctx: McpToolContext) {
  if (!ctx.setup) throw new Error('list_world_packs: this server has no setup service enabled');
  return { packs: ctx.setup.packs() };
}

/**
 * `use_world_pack`. The MCP-side counterpart of `POST /api/setup/pack`.
 *
 * Rebinds `currentStory` for the same reason the HTTP route does: installing a
 * pack creates one story per scenario, so the story this server was bound to
 * beforehand is not the one that was just chosen. Without the rebind the caller
 * would install a world and then keep playing a different one.
 */
export async function useWorldPackTool(ctx: McpToolContext, args: { packId: string; scenarioId?: string }) {
  if (!ctx.setup) throw new Error('use_world_pack: this server has no setup service enabled');
  if (ctx.user) await assertPrivateStoryCreationReady(ctx.db, ctx.user.id);
  const result = await ctx.setup.usePack(args.packId, args.scenarioId, { world: await ctx.world(), user: ctx.user ?? null });
  // This connection follows the scenario it just installed. No server-wide pointer
  // to move, so no other client is dragged along.
  ctx.selectStory?.(result.storyId);
  return result;
}

/** `get_setup_job`. Polls a job started by discover_world/commit_ingest/create_custom_world. The MCP-side counterpart of `GET /api/setup/job/:id`. */
export async function getSetupJobTool(ctx: McpToolContext, args: { id: string }) {
  if (!ctx.setup) throw new Error('get_setup_job: this server has no setup service enabled');
  // Only this connection's user's own jobs (or any, for an admin).
  const job = ctx.setup.jobs.get(args.id, ctx.user ?? null);
  if (!job) throw new Error(`get_setup_job: no such job ${args.id}`);
  return job;
}

/** `cancel_setup_job`. The MCP-side counterpart of `POST /api/setup/job/:id/cancel` \u2014 cooperative cancellation; keeps whatever the job already wrote. */
export async function cancelSetupJobTool(ctx: McpToolContext, args: { id: string }) {
  if (!ctx.setup) throw new Error('cancel_setup_job: this server has no setup service enabled');
  const viewer = ctx.user ?? null;
  if (!ctx.setup.jobs.get(args.id, viewer)) throw new Error(`cancel_setup_job: no such job ${args.id}`);
  return { cancelled: ctx.setup.jobs.cancel(args.id, viewer) };
}

/**
 * `reset_world`. The MCP-side counterpart of `POST /api/setup/reset` \u2014 wipes
 * the whole world file (canon included, every story dropped, one blank story
 * created to replace them) so the wizard can be run again. Genuinely
 * destructive \u2014 there is no undo, and unlike `create_story`/`fork_story` this
 * discards every existing story in the file, not just the current one.
 */
export async function resetStoryTool(ctx: McpToolContext) {
  if (!ctx.setup) throw new Error('reset_story: this server has no setup service enabled');
  if (ctx.user) await assertPrivateStoryCreationReady(ctx.db, ctx.user.id);
  // Renamed from `reset_world`, and narrowed to match. The old tool deleted every
  // story in the file *and* canon, which is why its own doc warned there was no
  // undo; this discards one playthrough and leaves canon and every other story
  // alone. Rebuilding canon is `rebuild_canon` below — separating them is what the
  // Postgres user/system split made possible.
  //
  // This connection's own story. The setup service's getter is the instance's
  // most recently played story, so a reset through it deleted somebody else's.
  const storyId = await ctx.setup.resetMyStory({ world: await ctx.world(), user: ctx.user ?? null });
  ctx.selectStory?.(storyId);
  return { ok: true, storyId };
}

/**
 * `rebuild_canon`. Empties a canon world so it can be re-ingested, leaving every
 * story's chronicle and prose intact.
 *
 * Impossible before the Postgres migration: canon and stories shared a file, so
 * there was no way to rebuild the source material without destroying the writing
 * built on it. Stories reading the world keep everything and will reference canon
 * ids that no longer resolve until it is re-ingested, which the integrity check
 * reports rather than hides.
 *
 * Admin-only, exactly as `POST /api/canon/rebuild` is: the canon belongs to every
 * reader of the world, not to this connection. And the world emptied is the one
 * this connection's own story reads, never the service's getter's.
 */
export async function rebuildCanonTool(ctx: McpToolContext) {
  if (!ctx.setup) throw new Error('rebuild_canon: this server has no setup service enabled');
  if (ctx.user && !ctx.user.isAdmin) throw new Error('rebuild_canon: restricted to administrators');
  const worldId = (await ctx.world()).sources[0]?.worldId;
  if (worldId === undefined) throw new Error('rebuild_canon: this story reads no canon world');
  return ctx.setup.rebuildCanon(worldId);
}

// ------------------------------------------- ChatGPT search/fetch compatibility

/**
 * `search` and `fetch` — the two read-only tools OpenAI's own MCP guide says a
 * server "should implement" for ChatGPT's plugin/deep-research surfaces
 * (confirmed against platform.openai.com/docs/mcp, not inferred only from
 * `.design/MCP-CONNECTOR.md` §4, which predicted this gap and listed the pair
 * as not started).
 *
 * Why they exist alongside the richer tools above rather than replacing any of
 * them: ChatGPT looks these up *by name*. Our nearest equivalent is called
 * `search_entities`, and nothing was named `fetch` at all, so an authenticated
 * ChatGPT connector discovered zero tools it recognized — the exact symptom
 * that prompted this. Claude accepts any tool shape and was unaffected either
 * way; this is purely additive, so it stays unaffected.
 *
 * The `{id, title, url}` / `{id, title, text, url, metadata}` shapes are
 * OpenAI's, not ours.
 *
 * Ids are passed through *verbatim*, with no wrapper prefix of our own,
 * because every id this returns is already self-identifying: facts are
 * `fact:<uuid>` (`ChronicleStore.addFact`), threads `thread:<uuid>`
 * (`world.ts`), turns `turn:<uuid>` (`ChronicleStore.addTurn`), and entities
 * carry a type prefix (`char:`, `place:`, ...). An earlier draft here added its
 * own `entity:`/`fact:`/... prefix and stripped it again in `fetch`; that
 * double-prefixed the three that were already prefixed, and — caught by the
 * round-trip test below rather than by reading it — broke `fetch` on a *bare*
 * native turn id, since stripping `turn:` left an id `getTurn` cannot match.
 * Dispatching on the native prefix removes the whole class of bug and makes a
 * bare id from any other tool work for free.
 *
 * `url` is required by the shape but this app has no per-resource public URLs
 * (the inspector is a SPA with client-side routing, and a deployment may be
 * IP-allowlisted or not public at all — see `deploy/README.md`). A stable
 * `fabulist://` URI is honest about being an identifier rather than inventing
 * an `https://` link that would 404 for whoever clicked it.
 */
function searchUri(id: string): string {
  return `fabulist://${id}`;
}

export async function searchTool(ctx: McpToolContext, args: { query: string }) {
  const world = await ctx.world();
  const query = args.query.trim();
  const results: Array<{ id: string; title: string; url: string }> = [];

  if (!query) return { results };

  for (const entity of await world.graph.search(query, 20)) {
    results.push({ id: entity.id, title: `${entity.name} — ${entity.type}`, url: searchUri(entity.id) });
  }

  // Facts and threads have no store-level text search (unlike `graph.search`),
  // so they are filtered here. Case-insensitive substring, deliberately the
  // same crude match the rest of this app uses for prose-ish text; anything
  // smarter belongs in the store, shared with the web UI, not bolted on here.
  const needle = query.toLowerCase();

  for (const fact of await world.chronicle.facts(500)) {
    if (!fact.text.toLowerCase().includes(needle)) continue;
    results.push({
      id: fact.id,
      title: fact.text.length > 80 ? `${fact.text.slice(0, 77)}...` : fact.text,
      url: searchUri(fact.id),
    });
  }

  for (const thread of await world.threads.all()) {
    if (!`${thread.title} ${thread.stakes}`.toLowerCase().includes(needle)) continue;
    results.push({
      id: thread.id,
      title: `${thread.title} (tension ${thread.tension})`,
      url: searchUri(thread.id),
    });
  }

  return { results };
}

/**
 * `fetch`. Resolves any id `search` returned — or any id a calling model saw
 * from one of the other tools — to full text plus metadata.
 */
export async function fetchTool(ctx: McpToolContext, args: { id: string }) {
  const world = await ctx.world();
  const id = args.id.trim();

  if (id.startsWith('fact:')) {
    const fact = (await world.chronicle.facts(1000)).find((f) => f.id === id);
    if (!fact) throw new Error(`fetch: no fact ${id}`);
    return {
      id,
      title: 'Fact',
      text: fact.text,
      url: searchUri(id),
      metadata: { scene: fact.scene, layer: fact.layer },
    };
  }

  if (id.startsWith('thread:')) {
    const thread = (await world.threads.all()).find((t) => t.id === id);
    if (!thread) throw new Error(`fetch: no thread ${id}`);
    const text = [
      thread.title,
      `Stakes: ${thread.stakes}`,
      `Possible resolutions:\n${thread.resolutions.map((r) => `- ${r}`).join('\n')}`,
    ].join('\n');
    return {
      id,
      title: thread.title,
      text,
      url: searchUri(id),
      metadata: {
        tension: thread.tension,
        status: thread.status,
        parties: thread.parties,
        createdScene: thread.createdScene,
      },
    };
  }

  if (id.startsWith('turn:')) {
    const turn = await world.chronicle.getTurn(id);
    if (!turn) throw new Error(`fetch: no turn ${id}`);
    return {
      id,
      title: `Scene ${turn.scene}, turn ${turn.turn}`,
      text: turn.bookProse,
      url: searchUri(id),
      metadata: { scene: turn.scene, turn: turn.turn, rawInput: turn.rawInput, pinned: turn.pinned },
    };
  }

  // Anything else is an entity id (`char:`, `place:`, ...) or a plain name a
  // model passed through from get_cast.
  const entity = (await world.graph.get(id)) ?? (await world.graph.resolveName(id));
  if (!entity) {
    throw new Error(`fetch: unrecognized id '${id}' (expected an id from search, or an entity name)`);
  }
  // Sheet and neighbourhood overlap; the neighbours' names then come back in one
  // batch rather than one query each.
  const [sheet, adjacency] = await Promise.all([world.cast.get(entity.id), world.graph.neighbours(entity.id)]);
  const otherNames = await world.graph.getMany(adjacency.map((n) => n.otherId));
  const neighbours = adjacency.map((n) => `${n.edge.predicate} \u2192 ${otherNames.get(n.otherId)?.name ?? n.otherId}`);
  const text = [
    `${entity.name} (${entity.type})`,
    entity.summary,
    neighbours.length ? `\nRelations:\n${neighbours.map((l) => `- ${l}`).join('\n')}` : '',
    sheet ? `\nSheet:\n${JSON.stringify(sheet, null, 2)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    id: entity.id,
    title: entity.name,
    text,
    url: searchUri(entity.id),
    metadata: { type: entity.type, layer: entity.layer, provenance: entity.provenance, confidence: entity.confidence },
  };
}
