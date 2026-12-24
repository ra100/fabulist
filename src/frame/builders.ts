/**
 * Role-specific frame builders. See DESIGN.md §9.1.
 *
 * The point of the Referee/Director/Narrator split is that no single call needs
 * the whole picture. A monolithic prompt would not fit in 64k; split, every call
 * is comfortable and each prompt is cleaner as a side effect.
 *
 * Two rendering densities per entity (full sheet vs thumbnail) saves more than
 * any other optimisation here.
 */
import { ACTIVE_THREAD_BUDGET } from '../domain/thread-policy.ts';
import type {
  CharacterSheet,
  Entity,
  EntityId,
  Frame,
  SessionState,
  Thread,
} from '../domain/types.ts';
import { summaryForTurn } from '../domain/turn-summary.ts';
import type { World } from '../store/index.ts';
import { storyLayout } from '../loop/history.ts';
import { assembleFrame, Priority, type SlotSpec } from './budget.ts';
import { extractSlots } from './extract-slots.ts';
import type { Tokenizer } from './tokenizer.ts';

/** An entity the Referee allowed into being this turn; it is stored with the delta. */
export type SpawnedEntity = Pick<Entity, 'id' | 'type' | 'name' | 'summary'>;

export interface FrameContext {
  world: World;
  session: SessionState;
  tokenizer: Tokenizer;
  budget: number;
  /** Player's raw input for this turn, when relevant to the role. */
  rawInput?: string;
  /** Agreed facts handed from Referee/Director to the Narrator. */
  agreedBeat?: string;
}

// --------------------------------------------------------------- renderers

/**
 * Infobox fields worth spending frame tokens on, in render order.
 *
 * Pass A writes *every* infobox field onto `entity.props` (`ingest/passA.ts`),
 * which for a real wiki is dozens of keys per page — image filenames, template
 * bookkeeping, appearance counts, voice actors. Rendering all of it would spend
 * the budget on noise and, worse, hand the Narrator real-world production
 * trivia as if it were in-world fact.
 *
 * So: a whitelist, not a dump. These are the keys that answer questions the
 * prose actually asks — who is this, whose side are they on, are they alive —
 * and they are the ones Fandom character/location/faction infoboxes agree on
 * most often. Deliberately excluded even though they are common: `image`,
 * `appearances`, `voice`/`actor`, `first`/`last` (real-world publication
 * order, not in-world time — see `.design/DBFIXES.md` C3 for why in-world
 * dates need their own treatment rather than being smuggled in here).
 *
 * `props.categories` is excluded too: it is an array of wiki taxonomy that
 * already drove `inferEntityType`, and re-rendering it tells the model how the
 * wiki is filed rather than what is true in the world.
 */
const PROP_KEYS = [
  'species',
  'race',
  'gender',
  'age',
  'born',
  'died',
  'status',
  'occupation',
  'title',
  'titles',
  'rank',
  'affiliation',
  'allegiance',
  'faction',
  'leader',
  'ruler',
  'members',
  'headquarters',
  'region',
  'location',
  'terrain',
  'population',
  'founded',
  'relatives',
  'family',
  'spouse',
  'allies',
  'enemies',
] as const;

/** Per-value cap. Long infobox values are usually a leaked list or stray markup. */
const PROP_VALUE_MAX = 120;

/**
 * The whitelisted slice of `props`, rendered deterministically.
 *
 * Order follows `PROP_KEYS` rather than insertion order so the same entity
 * renders identically across turns — a frame that reshuffles between calls
 * makes prompt-level caching useless and diffs unreadable.
 *
 * `maxKeys` bounds the worst case: a wiki that happens to fill every
 * whitelisted field should not quietly cost more than a thumbnail's worth of
 * budget when rendered for a dozen characters at once.
 */
export function renderProps(e: Entity, maxKeys = 8, skip: ReadonlySet<string> = new Set()): string {
  const out: string[] = [];
  for (const key of PROP_KEYS) {
    if (out.length >= maxKeys) break;
    if (skip.has(key)) continue;
    const raw = e.props[key];
    // Only scalars: an object or array here is either wiki bookkeeping or a
    // structure whose stringification would be noise ("[object Object]").
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const value = String(raw).replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const clipped = value.length > PROP_VALUE_MAX ? `${value.slice(0, PROP_VALUE_MAX - 1).trimEnd()}…` : value;
    out.push(`${key}: ${clipped}`);
  }
  return out.join(' | ');
}

/**
 * Props that `ingest/passA.ts` already copies onto the character sheet:
 * `affiliation` → `identity.allegiances`, `occupation` → `competencies`, and
 * the page summary → `arc`. `renderSheet` renders those sheet fields anyway, so
 * including the props copy too prints each fact twice in the same block.
 *
 * Skipped on the sheet path only. A thumbnail has no sheet beside it, so there
 * `affiliation` is the single most useful key available and must not be
 * suppressed. Kept as an explicit list next to the renderer rather than derived
 * at runtime: the duplication comes from a specific mapping in Pass A, and if
 * that mapping changes this should be updated deliberately rather than silently
 * tracking it.
 */
const SHEET_DUPLICATED_PROPS: ReadonlySet<string> = new Set(['affiliation', 'allegiance', 'occupation', 'role']);

/**
 * Cheap one-liner. Most of the cast never needs more than this.
 *
 * Gets a two-key slice of `props` rather than none: for an offstage name the
 * difference between "id=char:x name=Sered (Character)" and the same line plus
 * "status: dead | affiliation: the garrison" is most of what the Director needs
 * to decide whether to reach for them at all.
 */
export function thumbnail(e: Entity): string {
  const s = e.summary ? ` — ${e.summary}` : '';
  const p = renderProps(e, 2);
  return `id=${e.id} name=${e.name} (${e.type})${s}${p ? ` [${p}]` : ''}`;
}

/** Full sheet, for characters actually on stage. */
export function renderSheet(e: Entity, sheet: CharacterSheet): string {
  const L: string[] = [`id=${e.id} name=${e.name}`];
  if (e.summary) L.push(`summary: ${e.summary}`);
  // Canon attributes before authored ones: species/status/born are what the
  // source material asserts, and a sheet's goals and wounds read against that
  // background rather than instead of it. Fields Pass A already mirrored onto
  // the sheet are skipped here so each fact appears once per block.
  const props = renderProps(e, 8, SHEET_DUPLICATED_PROPS);
  if (props) L.push(props);
  const id = sheet.identity;
  if (id.goals.length) L.push(`goals: ${id.goals.join('; ')}`);
  if (id.wounds.length) L.push(`wounds: ${id.wounds.join('; ')}`);
  if (id.fears.length) L.push(`fears: ${id.fears.join('; ')}`);
  if (id.allegiances.length) L.push(`allegiances: ${id.allegiances.join('; ')}`);
  if (id.competencies.length) L.push(`competencies: ${id.competencies.join('; ')}`);
  if (id.arc) L.push(`arc: ${id.arc}`);
  const v = sheet.voice;
  if (v.diction) L.push(`voice: ${v.diction}`);
  if (v.tics.length) L.push(`verbal tics: ${v.tics.join('; ')}`);
  if (v.samples.length) L.push(`sample lines: ${v.samples.map((s) => `"${s}"`).join(' ')}`);
  if (v.never.length) L.push(`never says: ${v.never.join('; ')}`);
  const c = sheet.condition;
  const cond = [
    c.mood && `mood ${c.mood}`,
    c.injuries.length && `injuries ${c.injuries.join(', ')}`,
    c.inventory.length && `carrying ${c.inventory.join(', ')}`,
    c.intent && `intent ${c.intent}`,
  ].filter(Boolean);
  if (cond.length) L.push(`condition: ${cond.join(' | ')}`);
  if (sheet.locks.length) L.push(`LOCKED (treat as ground truth): ${sheet.locks.join(', ')}`);
  return L.join('\n');
}

/** Vows are rendered with ids so the integrity gate can name what it blocked. */
export function renderVows(sheet: CharacterSheet): string {
  if (!sheet.contract.vows.length) return '';
  const vows = [...sheet.contract.vows].sort((a, b) => a.rank - b.rank);
  const lines = vows.map(
    (v) => `id=${v.id} rank=${v.rank} ${v.broken ? '[BROKEN]' : '[held]'} ${v.text}`,
  );
  const c = sheet.contract;
  if (c.drives.length) lines.push(`drives: ${c.drives.join('; ')}`);
  if (c.breakingPoint) lines.push(`breaking point: ${c.breakingPoint}`);
  if (c.costOfBreak) lines.push(`cost of breaking: ${c.costOfBreak}`);
  return lines.join('\n');
}

function renderThreads(threads: Thread[]): string {
  return threads
    .map(
      (t) =>
        `id=${t.id} tension=${t.tension.toFixed(2)} ${t.title} | stakes: ${t.stakes} | possible: ${t.resolutions.join(' / ')}`,
    )
    .join('\n');
}

function renderStyle(session: SessionState): string {
  const s = session.style;
  const lines = [
    `pov: ${s.pov}`,
    `tense: ${s.tense}`,
    `register: ${s.register}`,
    `density: ${s.density}`,
    `genre: ${s.genreLens}`,
    `humor: ${s.humor}`,
    `pacing: ${s.pacing}`,
    `dialogue ratio: ~${Math.round(s.dialogueRatio * 100)}%`,
    `target length: ~${s.sceneTarget} words`,
  ];
  if (s.comparables.length) lines.push(`echo the register of: ${s.comparables.join(', ')}`);
  if (s.forbidden.length) lines.push(`never write: ${s.forbidden.join('; ')}`);
  if (s.contentBounds.length) lines.push(`content bounds: ${s.contentBounds.join('; ')}`);
  return lines.join('\n');
}

// ----------------------------------------------------------------- helpers

function presentIds(ctx: Pick<FrameContext, 'world' | 'session'>): EntityId[] {
  const { world, session } = ctx;
  const ids = new Set<EntityId>();
  if (session.playerCharacterId) ids.add(session.playerCharacterId);
  const player = world.cast.get(session.playerCharacterId);
  for (const id of player?.condition.presentWith ?? []) ids.add(id);
  // Anyone whose condition places them in this location is on stage.
  if (session.currentLocationId) {
    for (const sheet of world.cast.list()) {
      if (sheet.condition.locationId === session.currentLocationId) ids.add(sheet.entityId);
    }
  }
  return [...ids];
}

function neighbourhood(ctx: FrameContext, ids: EntityId[], hops = 1): string {
  const { world, session } = ctx;
  const seen = new Set<EntityId>(ids);
  const lines: string[] = [];
  let frontier = ids;
  for (let h = 0; h < hops; h++) {
    const next: EntityId[] = [];
    for (const id of frontier) {
      for (const { edge, otherId } of world.graph.neighbours(id, session.scene)) {
        const other = world.graph.get(otherId);
        if (!other) continue;
        lines.push(`${edge.subject} -[${edge.predicate} w=${edge.weight.toFixed(2)}]-> ${edge.object}`);
        if (!seen.has(otherId)) {
          seen.add(otherId);
          next.push(otherId);
          lines.push(`  ${thumbnail(other)}`);
        }
      }
    }
    frontier = next;
  }
  return [...new Set(lines)].join('\n');
}

function recentProse(ctx: FrameContext, maxTurns = 8): string {
  return ctx.world.chronicle
    .recentTurns(maxTurns)
    .filter((t) => t.bookProse)
    .map((t) => t.bookProse)
    .join('\n\n');
}

function turnSummaries(ctx: FrameContext, maxTurns = 32): string {
  return ctx.world.chronicle
    .recentTurns(maxTurns)
    .map((turn) => ({ turn, summary: summaryForTurn(turn) }))
    .filter(({ summary }) => summary)
    .map(({ turn, summary }) => `turn ${turn.scene}.${turn.turn}: ${summary}`)
    .join('\n');
}

function sceneSummaries(ctx: FrameContext): string {
  const completedScenes = new Set(storyLayout(ctx.world).turns.filter((turn) => turn.scene < ctx.session.scene).map((turn) => turn.scene));
  return ctx.world.chronicle
    .scenes()
    .filter((s) => completedScenes.has(s.scene) && s.summary)
    .map((s) => `scene ${s.scene}: ${s.summary}`)
    .join('\n');
}

/**
 * What the present characters know and do not. Without this, NPCs react to
 * information they could not possess — the most immersion-breaking failure here.
 */
function epistemicMask(ctx: FrameContext): string {
  const { world, session } = ctx;
  const lines: string[] = [];
  const known = world.chronicle.knowledgeOf(session.playerCharacterId);
  if (known.length) {
    lines.push('player character knows:');
    for (const k of known.slice(0, 12)) {
      lines.push(`  [${k.level}${k.distortion > 0 ? ` distorted=${k.distortion.toFixed(2)}` : ''}] ${k.text}`);
    }
  }
  const hidden = world.chronicle.factsUnknownTo(session.playerCharacterId, 12);
  if (hidden.length) {
    lines.push('TRUE but the player character does NOT know (do not leak these):');
    for (const f of hidden) lines.push(`  ${f.text}`);
  }
  return lines.join('\n');
}

function locationCard(ctx: FrameContext): string {
  const { world, session } = ctx;
  if (!session.currentLocationId) return '';
  const loc = world.graph.get(session.currentLocationId);
  if (!loc) return '';
  // The full whitelist here, not `thumbnail`'s two-key slice: this is the place
  // the scene is actually happening in, so terrain, region and ruler are worth
  // the tokens in a way they are not for a name merely mentioned in passing.
  const lines = [`id=${loc.id} name=${loc.name} (${loc.type})${loc.summary ? ` — ${loc.summary}` : ''}`];
  const props = renderProps(loc);
  if (props) lines.push(`  ${props}`);
  for (const { edge, otherId } of world.graph.neighbours(loc.id, session.scene).slice(0, 12)) {
    const other = world.graph.get(otherId);
    if (other) lines.push(`  ${edge.predicate}: ${other.name}`);
  }
  return lines.join('\n');
}

function presentCastBlock(ctx: FrameContext, ids: EntityId[]): string {
  const { world } = ctx;
  return ids
    .map((id) => {
      const e = world.graph.get(id);
      if (!e) return '';
      return renderSheet(e, world.cast.getOrBlank(id));
    })
    .filter(Boolean)
    .join('\n\n');
}

function styleAnchors(ctx: FrameContext): string {
  const anchors = ctx.world.chronicle.anchors(3);
  if (!anchors.length) return '';
  return ['Passages the author liked. Match this texture, do not copy the words:', ...anchors.map((a) => `"${a.text}"`)].join(
    '\n',
  );
}

// --------------------------------------------------------------- builders

/** Integrity only needs the acting character and their contract. ~4k. */
export function buildIntegrityFrame(ctx: FrameContext, actorId: EntityId): Frame {
  const { world } = ctx;
  const actor = world.graph.get(actorId);
  const sheet = world.cast.getOrBlank(actorId);
  const specs: SlotSpec[] = [
    { name: 'vows', priority: Priority.styleContract, content: renderVows(sheet), evictable: false },
    {
      name: 'actor',
      priority: Priority.presentCast,
      content: actor ? renderSheet(actor, sheet) : `id=${actorId}`,
      evictable: false,
      maxTokens: 900,
    },
    { name: 'turn-summaries', priority: Priority.turnSummaries, content: turnSummaries(ctx), maxTokens: 1200, preserveEnd: true },
    { name: 'recent-behaviour', priority: Priority.recentProse, content: recentProse(ctx, 3), maxTokens: 600, preserveEnd: true },
    { name: 'player-input', priority: Priority.agreedBeat, content: ctx.rawInput ?? '', evictable: false },
  ];
  return assembleFrame(specs, { budget: ctx.budget, tokenizer: ctx.tokenizer });
}

/** Referee needs facts and constraints, not prose style. ~12k. */
export function buildRefereeFrame(ctx: FrameContext): Frame {
  const ids = presentIds(ctx);
  const specs: SlotSpec[] = [
    { name: 'location', priority: Priority.locationCard, content: locationCard(ctx), maxTokens: 500 },
    { name: 'present-cast', priority: Priority.presentCast, content: presentCastBlock(ctx, ids), evictable: false, maxTokens: 2000 },
    { name: 'neighbourhood', priority: Priority.neighbourhood, content: neighbourhood(ctx, ids, 1), maxTokens: 1400 },
    { name: 'turn-summaries', priority: Priority.turnSummaries, content: turnSummaries(ctx), maxTokens: 1200, preserveEnd: true },
    { name: 'epistemic-mask', priority: Priority.epistemicMask, content: epistemicMask(ctx), maxTokens: 700 },
    { name: 'knobs', priority: Priority.styleContract, content: `canonFidelity=${ctx.session.knobs.canonFidelity} danger=${ctx.session.knobs.danger}`, evictable: false },
    { name: 'divergences', priority: Priority.sceneSummaries, content: ctx.world.chronicle.divergences().slice(-6).map((d) => `${d.kind}: ${d.detail}`).join('\n'), maxTokens: 300 },
    { name: 'player-input', priority: Priority.agreedBeat, content: ctx.rawInput ?? '', evictable: false },
  ];
  return assembleFrame(specs, { budget: ctx.budget, tokenizer: ctx.tokenizer });
}

/** Director needs threads and agendas, not prose or deep lore. ~10k. */
export function buildDirectorFrame(ctx: FrameContext): Frame {
  const ids = presentIds(ctx);
  const { world, session } = ctx;
  const arrivals = world.consequences
    .pending()
    .filter((c) => c.maturity === 'ripening')
    .map((c) => `id=${c.id} actor=${c.actorId} action=${c.action} visibility=${c.visibility}`)
    .join('\n');
  const specs: SlotSpec[] = [
    { name: 'threads', priority: Priority.openThreads, content: renderThreads(world.threads.open(ACTIVE_THREAD_BUDGET)), evictable: false, maxTokens: 1200 },
    { name: 'directives', priority: Priority.styleContract, content: world.directives.active().map((d) => `[${d.strength}] ${d.text}`).join('\n'), evictable: false, maxTokens: 300 },
    { name: 'present-cast', priority: Priority.presentCast, content: ids.map((id) => { const e = world.graph.get(id); return e ? thumbnail(e) : ''; }).filter(Boolean).join('\n'), maxTokens: 600 },
    { name: 'pending-arrivals', priority: Priority.pendingArrivals, content: arrivals, maxTokens: 500 },
    { name: 'turn-summaries', priority: Priority.turnSummaries, content: turnSummaries(ctx), maxTokens: 1200, preserveEnd: true },
    { name: 'epistemic-mask', priority: Priority.epistemicMask, content: epistemicMask(ctx), maxTokens: 600 },
    { name: 'scene-summaries', priority: Priority.sceneSummaries, content: sceneSummaries(ctx), maxTokens: 800, preserveEnd: true },
    { name: 'knobs', priority: Priority.styleContract, content: `canonFidelity=${session.knobs.canonFidelity} danger=${session.knobs.danger} pacing=${session.knobs.pacing} npcAgency=${session.knobs.npcAgency}`, evictable: false },
    { name: 'player-input', priority: Priority.agreedBeat, content: ctx.rawInput ?? '', evictable: false },
  ];
  return assembleFrame(specs, { budget: ctx.budget, tokenizer: ctx.tokenizer });
}

/** Narrator needs the agreed beat, present cast, style, and recent prose. ~28k. */
export function buildNarratorFrame(ctx: FrameContext): Frame {
  const ids = presentIds(ctx);
  const { world } = ctx;
  const others = world.graph
    .list({ limit: 40, minSalience: 0.2 })
    .filter((e) => !ids.includes(e.id))
    .slice(0, 12);
  const specs: SlotSpec[] = [
    { name: 'style-contract', priority: Priority.styleContract, content: renderStyle(ctx.session), evictable: false },
    { name: 'style-anchors', priority: Priority.styleContract - 1, content: styleAnchors(ctx), evictable: false, maxTokens: 500 },
    { name: 'agreed-beat', priority: Priority.agreedBeat, content: ctx.agreedBeat ?? '', evictable: false },
    { name: 'present-cast', priority: Priority.presentCast, content: presentCastBlock(ctx, ids), evictable: false, maxTokens: 2600 },
    { name: 'location', priority: Priority.locationCard, content: locationCard(ctx), maxTokens: 600 },
    {
      name: 'recent-prose', priority: Priority.recentProse, content: recentProse(ctx, 6),
      maxTokens: 2200, preserveEnd: true,
    },
    { name: 'turn-summaries', priority: Priority.turnSummaries, content: turnSummaries(ctx), maxTokens: 1200, preserveEnd: true },
    { name: 'epistemic-mask', priority: Priority.epistemicMask, content: epistemicMask(ctx), maxTokens: 700 },
    { name: 'scene-summaries', priority: Priority.sceneSummaries, content: sceneSummaries(ctx), maxTokens: 900, preserveEnd: true },
    { name: 'cast-thumbnails', priority: Priority.castThumbnails, content: others.map(thumbnail).join('\n'), maxTokens: 500 },
    { name: 'player-input', priority: Priority.agreedBeat, content: ctx.rawInput ?? '', evictable: false },
  ];
  return assembleFrame(specs, { budget: ctx.budget, tokenizer: ctx.tokenizer });
}

/**
 * What the player could do next: their own sheet and who is with them, where
 * they are, how the scene has been reading, and the threads with an opening.
 * Seen only by the suggestion role, which proposes and never commits.
 */
export function buildSuggestFrame(ctx: FrameContext): Frame {
  const ids = presentIds(ctx);
  const { world } = ctx;
  const specs: SlotSpec[] = [
    { name: 'player', priority: Priority.agreedBeat, content: ctx.session.playerCharacterId, evictable: false },
    { name: 'vows', priority: Priority.presentCast, content: renderVows(world.cast.getOrBlank(ctx.session.playerCharacterId)), maxTokens: 400 },
    { name: 'present-cast', priority: Priority.presentCast, content: presentCastBlock(ctx, ids), evictable: false, maxTokens: 2000 },
    { name: 'location', priority: Priority.locationCard, content: locationCard(ctx), maxTokens: 600 },
    { name: 'recent-prose', priority: Priority.recentProse, content: recentProse(ctx, 3), maxTokens: 1500, preserveEnd: true },
    { name: 'threads', priority: Priority.openThreads, content: renderThreads(world.threads.open(ACTIVE_THREAD_BUDGET)), maxTokens: 800 },
    { name: 'directives', priority: Priority.styleContract, content: world.directives.active().map((d) => `[${d.strength}] ${d.text}`).join('\n'), maxTokens: 300 },
    { name: 'epistemic-mask', priority: Priority.epistemicMask, content: epistemicMask(ctx), maxTokens: 500 },
    { name: 'turn-summaries', priority: Priority.turnSummaries, content: turnSummaries(ctx, 12), maxTokens: 600, preserveEnd: true },
  ];
  return assembleFrame(specs, { budget: ctx.budget, tokenizer: ctx.tokenizer });
}

/** Extraction sees the prose it must convert, plus ids it may reference. */
export function buildExtractFrame(ctx: FrameContext, prose: string, spawned: SpawnedEntity[] = []): Frame {
  const ids = presentIds(ctx);
  const { world, session } = ctx;
  const around = session.currentLocationId ? [session.currentLocationId, ...ids] : ids;
  const links = around.flatMap((id) => world.graph.neighbours(id, session.scene));
  const nearby = [
    ...(session.currentLocationId ? [world.graph.get(session.currentLocationId)] : []),
    ...links.map((n) => world.graph.get(n.otherId)),
    ...world.graph.list({ limit: 40, minSalience: 0.2 }).slice(0, 12),
  ].filter((e): e is Entity => !!e);
  const specs = extractSlots({
    actorId: session.playerCharacterId,
    locationId: session.currentLocationId,
    present: ids.map((id) => ({ id, entity: world.graph.get(id), sheet: world.cast.getOrBlank(id) })),
    nearby: [...spawned, ...nearby],
    edges: links.map((n) => n.edge),
    threads: world.threads.open(ACTIVE_THREAD_BUDGET),
    prose,
    rawInput: ctx.rawInput ?? '',
  });
  return assembleFrame(specs, { budget: ctx.budget, tokenizer: ctx.tokenizer });
}

export { presentIds };
