/**
 * Setup service. The single entry point the UI talks to.
 *
 * The flow it enforces matters as much as the steps: nothing is committed until
 * the player has seen a preview with a page count and a cost. A crawl that
 * silently pulls three thousand pages of a continuity nobody cares about is the
 * likeliest way this whole step goes wrong, so the preview is not skippable.
 */
import { ensureCanonWorldFor, World } from '../store/index-pg.ts';
import type { Db } from '../db/pg.ts';
import type { SessionUser } from '../auth/config.ts';
import { assertWorldAccess } from '../store/access-pg.ts';
import { createStory, defaultWorldIds } from '../store/world-pg.ts';
import type { StoryId } from '../domain/types.ts';
import type { Registry } from '../providers/provider.ts';
import { WikiClient } from '../ingest/client.ts';
import {
  INGEST_CONTEXT_META_KEY,
  parseIngestContext,
  serializeIngestContext,
  type IngestContext,
} from '../ingest/context.ts';
import {
  crawl,
  discover,
  prune,
  type CrawlProgress,
  type CrawlResult,
  type DiscoveryPreview,
} from '../ingest/scope.ts';
import { runPassA } from '../ingest/passA-pg.ts';
import { LlmPassBExtractor } from '../ingest/passB-pg.ts';
import {
  applyPassB,
  depthByHops,
  emptyPassBCounters,
  specFor,
  parseBudget,
  budgetToWire,
  budgetLabel,
  UNLIMITED,
  type DepthMode,
  type DepthSpec,
  type IngestLimits,
} from '../ingest/depth-pg.ts';
import { WikiDirectory, type DirectoryOptions, type WikiCandidate } from './directory.ts';
import { SetupPlanner, type IngestPlan, type CharacterSketch } from './planner.ts';
import {
  applyCustomWorld,
  applyStyle,
  assignPlayerCharacter,
  proposeOpening,
  type ApplyCustomResult,
} from './apply-pg.ts';
import { JobRegistry, type Job, type JobHandle } from './jobs.ts';
import { seedWorld } from '../seed/verrow-pg.ts';
import { packById, packSummaries, type PackSummary } from '../packs/index.ts';
import { installPack } from '../packs/apply-pg.ts';

export type WorldSource = 'fandom' | 'custom' | 'sample';

export interface SetupServiceOptions {
  world: World | (() => World | Promise<World>);
  /**
   * The pool. Needed to start transactions: an ingest, a story reset and a canon
   * rebuild each have to be atomic, and a `World` holds a `Queryable` that may
   * already be inside a transaction and cannot begin another.
   */
  db: Db;
  providers: Registry;
  /** Injected for tests: fetchers for the directory and for wiki content. */
  directoryOptions?: DirectoryOptions;
  wikiFetcher?: ConstructorParameters<typeof WikiClient>[0]['fetcher'];
  jobs?: JobRegistry;
}

/**
 * Who a canon-authoring call acts for: the world the *request* resolved, and the
 * user it was resolved for.
 *
 * Passed per call rather than read from the service's own `world` getter, which
 * is built once per process — in `serve-pg` it is the login-off resolver, the
 * most recently played story on the instance. For a read that is at worst the
 * wrong answer; for authoring it is a persistent write, because a story with no
 * canon world gets *bound* to one on the way in. A signed-in wizard run through
 * that getter bound and filled whichever story was current for nobody in
 * particular, not the requester's. Omitted only where there is no request to act
 * for — tests and scripts — and there the getter is the right answer.
 */
export interface AuthoringTarget {
  world: World;
  /** Checked against the story's owner before anything is bound or written. */
  user: SessionUser | null;
  /** This call's text providers; omitted uses the service's own. */
  providers?: Registry;
}

/**
 * Canon is already being written for this story or world.
 *
 * Its own class so routes can answer 409 — a conflict the caller can wait out —
 * rather than folding it into "your request was malformed".
 */
export class SetupBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupBusyError';
  }
}

/**
 * The caller asked one ingest to read more than a non-administrator may.
 *
 * Its own class so routes can answer 403 — the request is well-formed, just not
 * this caller's to make — rather than 400.
 */
export class IngestBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngestBudgetError';
  }
}

export interface PreviewResult {
  preview: DiscoveryPreview;
  mode: DepthMode;
  seeds: string[];
  /** Time estimate in seconds, so "deep" is an informed choice. */
  estimatedSeconds: number;
  /**
   * The budgets this preview actually ran with, mode preset plus any
   * overrides, in JSON-safe form (`'all'` rather than `Infinity`). Returned
   * because a caller that passed no overrides still needs to know what it is
   * about to commit to, and because "the preview said 3,000 pages" should be
   * checkable against what the run does.
   */
  budgets: { maxPages: number | 'all'; hops: number | 'all'; passBMaxPages: number | 'all' };
}

export interface IngestJobResult {
  entities: number;
  edges: number;
  sheets: number;
  passB: { pages: number; relations: number; events: number; voiceCards: number; dropped: number } | null;
  playerCharacterId: string;
  opening: string;
  warnings: string[];
}

/**
 * Refuses an unlimited budget on the server-side ingest path.
 *
 * This service crawls live `api.php` (see `SetupService.client`) — it has no
 * dump-backed `PageSource` wired into it. An unlimited crawl there is a walk
 * until the link frontier runs dry: tens of thousands of requests against
 * somebody else's wiki, and unbounded rather than merely slow. So the
 * *budget* is uncapped (any finite page count you ask for is honoured, the
 * old 3,000 ceiling is gone) while *unlimited* stays a dump-only operation,
 * which today means `pnpm ingest --dump --mode=all`.
 *
 * Thrown rather than clamped: silently turning "all" into 3,000 pages is
 * exactly the kind of quiet substitution that makes an ingest look complete
 * when it is not.
 */
function assertBudgetIsServable(mode: DepthMode, spec: DepthSpec): void {
  if (Number.isFinite(spec.maxPages) && Number.isFinite(spec.hops)) return;
  throw new Error(
    `an unlimited ingest budget (mode "${mode}": maxPages=${budgetLabel(spec.maxPages)}, hops=${budgetLabel(spec.hops)}) ` +
      `is only supported against a wiki XML dump, which this server does not load. ` +
      `Run it offline instead — pnpm ingest --wiki=<url> --seed="…" --dump --mode=all --commit — ` +
      `or give a finite page budget here (any size; there is no 3,000-page ceiling any more).`,
  );
}

/**
 * The most one ingest may read for a signed-in caller who is not an
 * administrator: the `mid` preset the wizard defaults to — 600 pages over two
 * hops, with relation extraction on the core of them.
 *
 * `deep` is up to 3,000 model calls and a 3,000-page crawl of somebody else's
 * wiki, and the page and hop budgets are otherwise uncapped. That is the
 * operator's spend and the operator's standing with the wiki, so it is an
 * administrator's decision, not any account's. Login off (`null`) and admins
 * keep every budget `assertBudgetIsServable` allows.
 *
 * Thrown rather than clamped, for the reason that function gives.
 */
export function assertIngestBudgetFor(
  user: SessionUser | null | undefined,
  mode: DepthMode,
  limits: IngestLimits = {},
): void {
  if (!user || user.isAdmin) return;
  if (mode === 'deep' || mode === 'all') {
    throw new IngestBudgetError(`a ${mode} ingest needs an administrator; choose skim or mid`);
  }
  const ceiling = specFor('mid');
  const spec = specFor(mode, limits);
  if (spec.maxPages > ceiling.maxPages || spec.hops > ceiling.hops) {
    throw new IngestBudgetError(
      `without an administrator an ingest reads at most ${ceiling.maxPages} pages over ${ceiling.hops} hops`,
    );
  }
}

/**
 * One place that turns a phase's counters into the stage detail every ingest
 * path shows, so the wizard, the API and MCP all report progress identically.
 *
 * A percentage appears only when the total is real. During a crawl that means
 * a dump-backed source or a finite page budget; the live-crawl-with-no-budget
 * case falls back to "3,502 fetched, 1,900 queued", which is a true statement
 * about a moving target rather than a percentage against a guess — the
 * distinction `JobProgress`'s own header comment insists on.
 */
export function progressDetail(done: number, total: number | null, noun = 'pages'): string {
  const n = done.toLocaleString();
  if (!total || total <= 0) return `${n} ${noun}`;
  const pct = Math.min(100, Math.floor((done / total) * 100));
  return `${n} of ${total.toLocaleString()} ${noun} \u00b7 ${pct}%`;
}

async function saveIngestContext(world: World, ctx: IngestContext): Promise<void> {
  await world.chronicle.setMeta(INGEST_CONTEXT_META_KEY, serializeIngestContext(ctx));
}

async function loadIngestContext(world: World): Promise<IngestContext | null> {
  return parseIngestContext(await world.chronicle.getMeta(INGEST_CONTEXT_META_KEY, ''));
}

/**
 * The stored wire form of a world's budgets back into `IngestLimits`.
 * Tolerant on purpose: this is JSON that an older build wrote (no `budgets`
 * key at all) or that a hand-edited `meta` row could malform, and the right
 * answer to anything unreadable is "fall back to the mode preset", not a
 * thrown error that makes the world un-continuable.
 */
export function budgetsToLimits(budgets: IngestContext['budgets']): IngestLimits {
  if (!budgets) return {};
  const one = (v: number | 'all' | undefined): number | undefined => {
    if (v === 'all') return UNLIMITED;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const maxPages = one(budgets.maxPages);
  const hops = one(budgets.hops);
  const passBMaxPages = one(budgets.passBMaxPages);
  return {
    ...(maxPages !== undefined ? { maxPages } : {}),
    ...(hops !== undefined ? { hops } : {}),
    ...(passBMaxPages !== undefined ? { passBMaxPages } : {}),
  };
}

/**
 * Parses the three budget fields off a request body / MCP argument object into
 * `IngestLimits`. One place, so the REST routes and the MCP tools cannot drift
 * on what `"all"` or a bad value means — `parseBudget` throws on anything that
 * is neither a positive integer nor `"all"`.
 */
export function limitsFromWire(input: { maxPages?: unknown; hops?: unknown; passBMaxPages?: unknown }): IngestLimits {
  const maxPages = parseBudget(input.maxPages, 'maxPages');
  const hops = parseBudget(input.hops, 'hops');
  const passBMaxPages = parseBudget(input.passBMaxPages, 'passBMaxPages');
  return {
    ...(maxPages !== undefined ? { maxPages } : {}),
    ...(hops !== undefined ? { hops } : {}),
    ...(passBMaxPages !== undefined ? { passBMaxPages } : {}),
  };
}

export interface IngestHealth {
  /** False when this world was never ingested from a wiki (custom or sample). */
  hasContext: boolean;
  context: IngestContext | null;
  /** Pages Pass B has genuinely finished, across every ingest run on this wiki. */
  pagesDone: number;
  /** Pages Pass B attempted and failed — a dead token, a rate limit, and so on. */
  pagesFailed: number;
  /** Pages Pass A has logged that Pass B has not yet reached at all. */
  pagesPending: number;
}

/**
 * One unit of canon-authoring work's hold on the story and world it writes.
 *
 * Binding a world is transactional (`ensureCanonWorldFor`), but the story lock
 * ends when that transaction does, and an ingest or a pack install then writes
 * canon for minutes to hours outside it. Two such jobs for one story — a double
 * click, a retry while the first is still crawling, the web UI and an MCP client
 * at once — each bound safely and then interleaved Pass A upserts, meta and the
 * opening scene into the same world. Two *stories* reading one world do the same
 * thing to it, so the world is claimed as well as the story.
 *
 * Held in memory, for the whole lifetime of the work rather than for one
 * statement: a session advisory lock would pin a pooled connection for an entire
 * crawl, and `serve-pg` is a single process holding a single `SetupService`, so
 * the process is the scope that matters. A second claim is refused, not queued —
 * a queued ingest the player cannot see is indistinguishable from a hung one.
 */
class AuthoringClaim {
  private readonly inFlight: Map<string, string>;
  private readonly kind: string;
  private readonly held = new Set<string>();

  constructor(inFlight: Map<string, string>, kind: string) {
    this.inFlight = inFlight;
    this.kind = kind;
  }

  /** Claims this world's story and, once it has one, its canon world. All or none. */
  take(world: World): void {
    const keys = [`story:${world.storyId}`, ...(world.worldId === undefined ? [] : [`world:${world.worldId}`])].filter(
      (key) => !this.held.has(key),
    );
    for (const key of keys) {
      const holder = this.inFlight.get(key);
      if (holder) {
        throw new SetupBusyError(
          `${key.replace(':', ' ')} already has a ${holder} job writing canon; wait for it to finish, or cancel it`,
        );
      }
    }
    for (const key of keys) {
      this.inFlight.set(key, this.kind);
      this.held.add(key);
    }
  }

  release(): void {
    for (const key of this.held) this.inFlight.delete(key);
    this.held.clear();
  }

  /** `work`, releasing this claim when it settles, however it settles. */
  around<T>(work: (handle: JobHandle) => Promise<T>): (handle: JobHandle) => Promise<T> {
    return async (handle) => {
      try {
        return await work(handle);
      } finally {
        this.release();
      }
    };
  }
}

export class SetupService {
  /**
   * A getter, not a resolved `World`. Same reasoning as `Engine`/`Compactor`:
   * this service is held for the process lifetime, but which world/story is
   * "current" can change under it. `startIngest`/`startCustomWorld` in
   * particular capture this synchronously and use it later inside an async
   * job closure — exactly the shape that goes stale silently if it is a
   * resolved reference instead of a live one.
   */
  private getWorld: () => World | Promise<World>;
  private db: Db;
  private providers: Registry;
  private directory: WikiDirectory;
  private planner: SetupPlanner;
  private wikiFetcher: SetupServiceOptions['wikiFetcher'];
  readonly jobs: JobRegistry;
  /** Cached crawl per preview, so committing does not re-fetch every page. */
  private crawls = new Map<
    string,
    {
      crawl: CrawlResult;
      baseUrl: string;
      mode: DepthMode;
      limits: IngestLimits;
      title: string;
      seeds: string[];
      excludeCategories: string[];
    }
  >();
  /**
   * Canon writes in flight, keyed `story:<id>` and `world:<id>`, valued by the
   * kind of work holding the key. See `claimAuthoring`.
   */
  private authoring = new Map<string, string>();

  constructor(opts: SetupServiceOptions) {
    this.getWorld = typeof opts.world === 'function' ? opts.world : () => opts.world as World;
    this.db = opts.db;
    this.providers = opts.providers;
    this.directory = new WikiDirectory(opts.directoryOptions ?? {});
    // A getter, not a resolved provider: a live profile switch replaces what
    // `this.providers.get()` returns, and the planner must see that on its next
    // call rather than keep writing on whatever was live at construction.
    this.planner = new SetupPlanner(() => opts.providers.get('setup'));
    this.wikiFetcher = opts.wikiFetcher;
    this.jobs = opts.jobs ?? new JobRegistry();
  }

  private plannerFor(providers?: Registry): SetupPlanner {
    return providers ? new SetupPlanner(() => providers.get('setup')) : this.planner;
  }

  /**
   * True when this save has no canon yet, which is what the UI gates the wizard
   * on. An existence check rather than a count: see `GraphStore.isEmpty` for
   * why the difference is worth a method.
   */
  /**
   * Is there nothing to play yet — the question that decides whether the UI opens the
   * setup wizard or the library.
   *
   * Deliberately *not* "does my current story have canon". `graph.isEmpty()` counts only
   * the worlds a story sources, so a story with no sources reported empty on an instance
   * holding five populated public worlds, and the wizard sat in front of them offering
   * to ingest one from scratch. That is the wrong answer twice over: the canon exists,
   * and the fix is to pick a world rather than to build one.
   *
   * So this is fresh only when the *instance* has no public canon at all. A story with
   * no sources on a populated instance is now a library problem — choose a world — not a
   * setup problem.
   */
  async isFresh(): Promise<boolean> {
    if (!(await this.getWorld()).graph.isEmpty()) return false;
    return (await defaultWorldIds(this.db)).length === 0;
  }

  async resolveWiki(query: string): Promise<WikiCandidate[]> {
    return this.directory.resolve(query);
  }

  async startingPoints(baseUrl: string, hint = ''): Promise<Array<{ title: string; kind: string; members: number }>> {
    return this.directory.suggestStartingPoints(baseUrl, hint);
  }

  /** Free text plus a resolved wiki becomes an editable plan. */
  async plan(
    wish: string,
    wiki: WikiCandidate,
    providers?: Registry,
  ): Promise<IngestPlan & { startingPoints: Array<{ title: string; kind: string; members: number }> }> {
    const startingPoints = await this.startingPoints(wiki.baseUrl, wish);
    const plan = await this.plannerFor(providers).plan({ wish, wiki, startingPoints });
    return { ...plan, startingPoints };
  }

  private client(baseUrl: string): WikiClient {
    return new WikiClient({
      baseUrl,
      ...(this.wikiFetcher ? { fetcher: this.wikiFetcher } : {}),
      delayMs: this.wikiFetcher ? 0 : 200,
    });
  }

  /**
   * Crawls and reports what an ingest would cost, without writing anything.
   * The crawl is cached under a key the caller passes back to `startIngest`, so
   * confirming a preview does not pay for the fetch twice.
   *
   * `onProgress` is optional and exists so `discover` (below) can report real
   * stage/count during the crawl; called directly, `preview` stays a plain
   * async call with no job involved, which is what the test suite and any
   * caller not wired to `JobRegistry` still expect.
   *
   * `limits` raises or lowers the mode's page/hop budgets for this run. An
   * *unlimited* budget is refused here rather than attempted — see
   * `assertBudgetIsServable`.
   */
  async preview(
    baseUrl: string,
    seeds: string[],
    mode: DepthMode,
    excludeCategories: string[] = [],
    title = '',
    onProgress?: (info: CrawlProgress) => void,
    limits: IngestLimits = {},
  ): Promise<PreviewResult & { previewKey: string }> {
    const spec = specFor(mode, limits);
    assertBudgetIsServable(mode, spec);
    const client = this.client(baseUrl);
    const crawled = await crawl({ client, seeds, hops: spec.hops, maxPages: spec.maxPages, onProgress });
    const scoped = prune(crawled, { maxPages: spec.maxPages, excludeCategories });
    const preview = discover(scoped, { maxPages: spec.maxPages });

    // The budgets are part of the key: two previews of the same wiki and seeds
    // at different page budgets are different crawls, and sharing one cache
    // entry would let a commit run against the other one's scope.
    const previewKey = `${baseUrl}|${seeds.join(',')}|${mode}|${budgetToWire(spec.maxPages)}|${budgetToWire(spec.hops)}|${budgetToWire(spec.passBMaxPages)}`;
    this.crawls.set(previewKey, { crawl: scoped, baseUrl, mode, limits, title, seeds, excludeCategories });

    // Pass A is fast; Pass B is one model call per page and dominates everything.
    const selected = spec.passB === 'all' ? preview.candidatePages : Math.floor(preview.candidatePages * 0.25);
    const passBPages = spec.passB === 'none' ? 0 : Math.min(selected, spec.passBMaxPages);
    const estimatedSeconds = Math.round(preview.candidatePages * 0.15 + passBPages * 3);

    return {
      preview,
      mode,
      seeds,
      estimatedSeconds,
      budgets: {
        maxPages: budgetToWire(spec.maxPages),
        hops: budgetToWire(spec.hops),
        passBMaxPages: budgetToWire(spec.passBMaxPages),
      },
      previewKey,
    };
  }

  /**
   * Same work as `preview`, run as a background job so the UI can show real
   * progress instead of a bare "checking…" — a `mid`/`deep` crawl is easily
   * the slowest step in the whole wizard, and until now it was the one step
   * with no `JobRegistry` behind it at all.
   *
   * Also refines the character sketch against what the crawl actually found —
   * named characters, factions, locations — rather than leaving it as a guess
   * made from page *titles* before anything was read. Still just a proposal:
   * the result is returned for the player to edit, nothing is written to
   * canon here.
   */
  startDiscover(
    baseUrl: string,
    seeds: string[],
    mode: DepthMode,
    character: CharacterSketch,
    excludeCategories: string[] = [],
    title = '',
    limits: IngestLimits = {},
    ownerUserId?: string,
    providers?: Registry,
  ): Job<PreviewResult & { previewKey: string; character: CharacterSketch }> {
    return this.jobs.start('discover', async (handle) => {
      handle.stage('reading the wiki\u2019s map', 'finding pages in scope');
      const result = await this.preview(
        baseUrl,
        seeds,
        mode,
        excludeCategories,
        title,
        (info) => {
          // Counted in *pages*, not hops: a hop is a meaningless unit to watch
          // (hop 3 of 4 can be 90% of the work) and an unlimited crawl has no
          // hop total at all. Pages have an honest ceiling whenever the source
          // can count itself or a budget was given — see `info.pageTotal`.
          const detail = info.pageTotal
            ? progressDetail(info.pagesFetched, info.pageTotal)
            : `${info.pagesFetched.toLocaleString()} pages, ${info.queued.toLocaleString()} queued`;
          handle.stage('crawling', detail);
          handle.count(info.pagesFetched, info.pageTotal);
        },
        limits,
      );

      handle.stage('sharpening your character', 'matching it against what was actually found');
      const refined = await this.plannerFor(providers).refineCharacter(character, {
        characters: result.preview.characters,
        factions: result.preview.factions,
        locations: result.preview.locations,
      });

      handle.stage('done');
      return { ...result, character: refined };
    }, ownerUserId);
  }

  /**
   * Commits a previewed scope as a background job.
   *
   * Requires a preview key rather than accepting seeds directly, which makes the
   * "see the cost first" step structural instead of a convention the UI could
   * quietly skip.
   */
  startIngest(
    previewKey: string,
    plan: { character: CharacterSketch; style: Partial<IngestPlan['style']>; opening: string },
    target?: AuthoringTarget,
  ): Job<IngestJobResult> {
    const cached = this.crawls.get(previewKey);
    if (!cached) throw new Error('no preview for that key; run a preview first');

    const { crawl: scoped, baseUrl, mode, limits, title, seeds, excludeCategories } = cached;
    // Checked again here, not only at preview time: previews are cached under a
    // key anyone can reconstruct, so a non-admin could otherwise commit an
    // administrator's deep preview.
    assertIngestBudgetFor(target?.user, mode, limits);
    const spec = specFor(mode, limits);
    const wikiName = new URL(baseUrl).hostname.split('.')[0] ?? 'wiki';
    const claim = this.claimAuthoring('ingest', target);

    return this.jobs.start<IngestJobResult>(
      'ingest',
      claim.around(async (handle) => {
        // Resolved once, when the job actually starts running, not when it was
        // scheduled — and held for the job's whole lifetime rather than
        // re-resolved per step: an ingest is one continuous act of writing canon,
        // and letting the target world change mid-write would split the ingest
        // across two stories/worlds, which is a real corruption, not a stale-read.
        const world = await this.authoringWorld(claim, target, title || wikiName);
        await world.chronicle.setMeta('worldTitle', title || wikiName);
        // Persisted so a later session can offer "continue reading this wiki"
        // without asking the player to re-enter the universe, seeds and mode —
        // the whole reason a resume needs no return trip through the wizard.
        await saveIngestContext(world, {
          baseUrl,
          mode,
          seeds,
          excludeCategories,
          title,
          wikiName,
          budgets: {
            maxPages: budgetToWire(spec.maxPages),
            hops: budgetToWire(spec.hops),
            passBMaxPages: budgetToWire(spec.passBMaxPages),
          },
        });
        const warnings: string[] = [];
        const pages = [...scoped.pages.values()];

        handle.stage('building the graph', 'infoboxes, categories, links');
        const passA = await runPassA(this.db, world, pages, {
          depth: spec.level,
          // Crawl distance becomes depth, so the corner the player is in is
          // recorded as deeper than the rim — see `depthByHops`.
          depthByTitle: depthByHops(scoped, spec.level),
          wiki: wikiName,
          voiceCards: spec.voiceCards !== 'none',
          // Pass A knows its total from the first line, so this is the one phase
          // that can show a true percentage throughout. Over tens of thousands of
          // pages it is also long enough that silence reads as a hang.
          onProgress: (done, total, phase) => {
            handle.stage(phase === 'parsing' ? 'reading pages' : 'building the graph', progressDetail(done, total));
            handle.count(done, total);
          },
        });
        handle.log(`${passA.entities} entities, ${passA.edges} typed edges, ${passA.sheets} sheets`);
        if (passA.unmatchedRelationFields.length) {
          // Visible rather than silent: this is how you find out that a wiki
          // files its relations under names `RELATION_FIELDS` has never seen.
          handle.log(
            `infobox fields that look relational but matched no rule: ${passA.unmatchedRelationFields
              .slice(0, 8)
              .map((f) => `${f.field} (${f.count})`)
              .join(', ')}`,
          );
        }
        if (passA.skipped.length) handle.log(`skipped ${passA.skipped.length} thin or malformed page(s)`);

        const { passB, warnings: passBWarnings } = await this.runResumablePassB(world, handle, scoped, spec, wikiName, target?.providers);
        warnings.push(...passBWarnings);

        handle.stage('placing your character');
        const assigned = await assignPlayerCharacter(world, plan.character);
        warnings.push(...assigned.warnings);

        await applyStyle(world, plan.style);

        // Threads come from Pass B events and canon tension; if nothing emerged the
        // world is technically playable but has no pressure, which is worth saying.
        if ((await world.threads.open()).length === 0) {
          warnings.push('no open threads yet — the Director will have to invent the first pressure');
        }

        const opening = plan.opening || (await proposeOpening(world));
        await world.chronicle.upsertScene(1, { summary: '', chapter: 1 });

        handle.stage('done');
        return {
          entities: passA.entities,
          edges: passA.edges,
          sheets: passA.sheets,
          passB,
          playerCharacterId: assigned.playerCharacterId,
          opening,
          warnings,
        };
      }),
      target?.user?.id,
    );
  }

  /**
   * Runs Pass B over a scoped crawl, resuming rather than redoing: any page
   * this wiki already has marked `passb_status = 'done'` (from this run or an
   * earlier, interrupted one) is skipped outright. Shared by `startIngest`
   * and `continueIngest` — the wizard's first ingest and a later "finish
   * reading this wiki" are the same operation over a possibly-extended scope,
   * not two different code paths that could drift.
   *
   * Failures are recorded, not swallowed: `PassBOutput.failed` (set by
   * `LlmPassBExtractor` when the provider call itself threw — an expired
   * token, a rate limit, unparseable output) marks the page `'failed'`
   * instead of `'done'`, so the *next* resume retries exactly that page
   * rather than treating a dead credential as "read and found nothing".
   */
  private async runResumablePassB(
    world: World,
    handle: JobHandle,
    scoped: CrawlResult,
    spec: DepthSpec,
    wikiName: string,
    providers: Registry = this.providers,
  ): Promise<{ passB: IngestJobResult['passB']; warnings: string[] }> {
    const warnings: string[] = [];
    if (spec.passB === 'none') return { passB: null, warnings };

    const extractor = new LlmPassBExtractor({
      provider: providers.get('passb'),
      world,
      onError: (title, err) =>
        handle.log(`pass B failed on ${title}: ${err instanceof Error ? err.message : String(err)}`),
    });

    const selected =
      spec.passB === 'all'
        ? scoped.candidates
        : scoped.candidates.slice(0, Math.max(20, Math.floor(scoped.candidates.length * 0.25)));
    // The same cap `runPassB` applies (see `DepthSpec.passBMaxPages`). This
    // path duplicates target selection rather than calling `runPassB`, because
    // it needs per-page job progress and cooperative cancellation — so the cap
    // has to be applied here too, or a large crawl would quietly bill for one
    // model call per page on the server path while the CLI honoured the limit.
    // Candidates are score-sorted, so this keeps the best pages.
    const targets = Number.isFinite(spec.passBMaxPages) ? selected.slice(0, spec.passBMaxPages) : selected;
    if (targets.length < selected.length) {
      handle.log(
        `relation extraction capped at ${targets.length.toLocaleString()} of ${selected.length.toLocaleString()} pages, highest-scoring first`,
      );
    }

    const already = new Set(
      (
        await world.db.query<{ page_id: string }>(
          `SELECT page_id FROM ingest_pages WHERE world_id = $1 AND wiki = $2 AND passb_status = 'done'`,
          [this.requireWorldId(world), wikiName],
        )
      ).rows.map((r) => r.page_id),
    );
    const pending = targets.filter((c) => {
      const page = scoped.pages.get(c.title);
      return page && !already.has(page.pageId);
    });
    if (already.size) handle.log(`resuming: ${already.size} page(s) already extracted, ${pending.length} left`);

    handle.stage('reading the prose', progressDetail(0, pending.length));
    let done = 0;
    let failed = 0;
    const counters = emptyPassBCounters();

    for (const candidate of pending) {
      if (handle.cancelled()) {
        handle.log('cancelled; keeping what was already written');
        break;
      }
      const page = scoped.pages.get(candidate.title);
      const entity = page ? await world.graph.resolveName(candidate.title) : undefined;
      if (!page || !entity) continue;

      const out = await extractor.extract(page, entity);
      if (out.failed) {
        // Recorded so a later resume retries exactly this page, not silently
        // treated as "read and found nothing" — which is the failure mode
        // that made a dead token unresumable before this status existed.
        await world.db.query(
          `UPDATE ingest_pages SET passb_status = 'failed' WHERE world_id = $1 AND wiki = $2 AND page_id = $3`,
          [this.requireWorldId(world), wikiName, page.pageId],
        );
        failed++;
        handle.count(done + failed, pending.length);
        handle.stage('reading the prose', progressDetail(done + failed, pending.length));
        continue;
      }
      // One writer, shared with the CLI path. This loop used to carry its own
      // copy of the apply logic, which handled relations, voice and
      // contradictions but silently never created event nodes at all — so the
      // same pages produced a different graph depending on whether the ingest
      // came through the wizard or the CLI. See `applyPassB`.
      await applyPassB(world, spec, candidate.title, entity, out, counters);
      await world.db.query(
        `UPDATE ingest_pages SET passb_status = 'done' WHERE world_id = $1 AND wiki = $2 AND page_id = $3`,
        [this.requireWorldId(world), wikiName, page.pageId],
      );
      done++;
      handle.count(done + failed, pending.length);
      // Re-stated per page: this is the phase that runs for hours, so the
      // detail line is the only thing telling you it is still moving.
      handle.stage('reading the prose', progressDetail(done + failed, pending.length));
    }

    const st = extractor.stats;
    const dropped = st.droppedNoEvidence + st.droppedBadPredicate + st.droppedUnknownObject;
    const passB = {
      pages: done,
      relations: counters.edges,
      events: counters.events,
      voiceCards: counters.voiceCards,
      dropped,
    };
    handle.log(
      `kept ${counters.edges} relations, dropped ${dropped} unevidenced or unresolvable${failed ? `, ${failed} page(s) failed and can be resumed later` : ''}`,
    );
    handle.log(
      `${counters.events} event(s) with ${counters.eventParticipants} participant link(s); ` +
        `${counters.eventsSkipped} undated single-subject statement(s) kept on their entity instead of becoming nodes`,
    );
    if (failed)
      warnings.push(
        `${failed} page(s) could not be read (a dead token or rate limit, most likely) — this ingest can be continued later from Settings without re-reading what already succeeded`,
      );

    return { passB, warnings };
  }

  /**
   * What Settings shows: whether this world came from a wiki at all, and how
   * much of the last ingest's scope Pass B has actually finished. `pending`
   * covers both "never reached" (a page Pass A logged but Pass B has not yet
   * attempted, e.g. under mid's core-only subsetting) and, implicitly, a
   * wiki this world has no `ingest_pages` rows for yet.
   */
  async ingestHealth(): Promise<IngestHealth> {
    const world = await this.getWorld();
    const context = await loadIngestContext(world);
    if (!context) return { hasContext: false, context: null, pagesDone: 0, pagesFailed: 0, pagesPending: 0 };

    const { rows } = await world.db.query<{ done: string | null; failed: string | null; pending: string | null }>(
      `SELECT
         SUM(CASE WHEN passb_status = 'done' THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN passb_status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN passb_status = '' THEN 1 ELSE 0 END) AS pending
       FROM ingest_pages WHERE world_id = $1 AND wiki = $2`,
      [this.requireWorldId(world), context.wikiName],
    );
    const counts = {
      done: rows[0]?.done === null || rows[0]?.done === undefined ? 0 : Number(rows[0].done),
      failed: rows[0]?.failed === null || rows[0]?.failed === undefined ? 0 : Number(rows[0].failed),
      pending: rows[0]?.pending === null || rows[0]?.pending === undefined ? 0 : Number(rows[0].pending),
    };

    return {
      hasContext: true,
      context,
      pagesDone: counts.done ?? 0,
      pagesFailed: counts.failed ?? 0,
      pagesPending: counts.pending ?? 0,
    };
  }

  /**
   * Continues an ingest that was interrupted, or extends one with a broader
   * seed set or a deeper mode — the same mechanism either way, since both are
   * "re-crawl this scope, run Pass A (idempotent), run Pass B only on what
   * Pass B has not genuinely finished yet". Needs no return trip through the
   * wizard: `ingestHealth()`'s persisted context already has the wiki, seeds
   * and mode this world was built from.
   *
   * `overrides` lets a caller widen the scope for "read more" rather than
   * just "finish what was started" — a larger seed list, added exclusions, a
   * deeper mode, or a bigger page budget, all still resuming rather than
   * re-paying for pages already `done`. Raising `limits.maxPages` on a world
   * that was first read at 600 pages is the intended way to say "keep going,
   * further out" without starting over.
   */
  async continueIngest(
    overrides: { seeds?: string[]; mode?: DepthMode; excludeCategories?: string[]; limits?: IngestLimits } = {},
    providers?: Registry,
  ): Promise<Job<IngestJobResult>> {
    // On this service's pool: everything below writes canon (see `onOwnPool`).
    const world = await this.onOwnPool(await this.getWorld());
    const context = await loadIngestContext(world);
    if (!context)
      throw new Error(
        'this world has no wiki ingest to continue — it was not built from a wiki, or predates this feature',
      );

    const baseUrl = context.baseUrl;
    const mode = overrides.mode ?? context.mode;
    const seeds = overrides.seeds?.length ? overrides.seeds : context.seeds;
    const excludeCategories = overrides.excludeCategories ?? context.excludeCategories;
    // Budgets resolve newest-first: this call's overrides, else whatever this
    // world was last ingested with, else the mode preset.
    const limits: IngestLimits = { ...budgetsToLimits(context.budgets), ...(overrides.limits ?? {}) };
    const spec = specFor(mode, limits);
    assertBudgetIsServable(mode, spec);
    const wikiName = context.wikiName;
    // Writes canon into the same world an ingest does, so it takes the same claim.
    const claim = this.claimAuthoring('continue-ingest', { world, user: null });

    return this.jobs.start<IngestJobResult>(
      'continue-ingest',
      claim.around(async (handle) => {
        handle.stage('reading the wiki\u2019s map', 'finding pages in scope');
        const client = this.client(baseUrl);
        const crawled = await crawl({
          client,
          seeds,
          hops: spec.hops,
          maxPages: spec.maxPages,
          onProgress: (info) => {
            const detail = info.pageTotal
              ? progressDetail(info.pagesFetched, info.pageTotal)
              : `${info.pagesFetched.toLocaleString()} pages, ${info.queued.toLocaleString()} queued`;
            handle.stage('crawling', detail);
            handle.count(info.pagesFetched, info.pageTotal);
          },
        });
        const scoped = prune(crawled, { maxPages: spec.maxPages, excludeCategories });

        // Re-persist: a "read more" call may have widened seeds/mode/exclusions,
        // and the next resume should pick those up rather than the narrower
        // scope the very first ingest started from.
        await saveIngestContext(world, {
          baseUrl,
          mode,
          seeds,
          excludeCategories,
          title: context.title,
          wikiName,
          budgets: {
            maxPages: budgetToWire(spec.maxPages),
            hops: budgetToWire(spec.hops),
            passBMaxPages: budgetToWire(spec.passBMaxPages),
          },
        });

        const warnings: string[] = [];
        const pages = [...scoped.pages.values()];
        handle.stage('building the graph', 'infoboxes, categories, links');
        // Idempotent by construction (`passA.ts`'s doc comment): entity ids are
        // deterministic slugs, so re-running over pages already ingested
        // updates in place rather than duplicating.
        const passA = await runPassA(this.db, world, pages, {
          depth: spec.level,
          // Crawl distance becomes depth, so the corner the player is in is
          // recorded as deeper than the rim — see `depthByHops`.
          depthByTitle: depthByHops(scoped, spec.level),
          wiki: wikiName,
          voiceCards: spec.voiceCards !== 'none',
          onProgress: (done, total, phase) => {
            handle.stage(phase === 'parsing' ? 'reading pages' : 'building the graph', progressDetail(done, total));
            handle.count(done, total);
          },
        });
        handle.log(`${passA.entities} entities, ${passA.edges} typed edges, ${passA.sheets} sheets`);
        if (passA.unmatchedRelationFields.length) {
          // Visible rather than silent: this is how you find out that a wiki
          // files its relations under names `RELATION_FIELDS` has never seen.
          handle.log(
            `infobox fields that look relational but matched no rule: ${passA.unmatchedRelationFields
              .slice(0, 8)
              .map((f) => `${f.field} (${f.count})`)
              .join(', ')}`,
          );
        }

        const { passB, warnings: passBWarnings } = await this.runResumablePassB(world, handle, scoped, spec, wikiName, providers);
        warnings.push(...passBWarnings);

        handle.stage('done');
        return {
          entities: passA.entities,
          edges: passA.edges,
          sheets: passA.sheets,
          passB,
          playerCharacterId: (await world.session.get()).playerCharacterId,
          opening: '',
          warnings,
        };
      }),
    );
  }

  /** Builds an authored world from a description. No wiki involved. */
  startCustomWorld(
    description: string,
    style?: Partial<IngestPlan['style']>,
    target?: AuthoringTarget,
  ): Job<ApplyCustomResult> {
    const planner = this.plannerFor(target?.providers);
    // Claimed before the model is called, not after: a second request for the
    // same story is refused up front instead of paying to invent a world it
    // could never have written down.
    const claim = this.claimAuthoring('custom-world', target);

    return this.jobs.start<ApplyCustomResult>(
      'custom-world',
      claim.around(async (handle) => {
        handle.stage('inventing the world', 'locations, factions, cast');
        const raw = await planner.customWorld(description);

        // Resolved after the (only) await in this job, same reasoning as
        // startIngest: one continuous act of authoring canon, held for its
        // whole lifetime rather than re-resolved mid-write.
        const world = await this.authoringWorld(claim, target, String(raw.title ?? ''));
        handle.stage('writing it down');
        const result = await applyCustomWorld(world, raw);
        handle.log(`${result.entities} entities, ${result.edges} relations, ${result.threads} threads`);
        for (const w of result.warnings) handle.log(w);

        if (style) await applyStyle(world, style);
        if (!result.opening) result.opening = await proposeOpening(world);

        handle.stage('done');
        return result;
      }),
      target?.user?.id,
    );
  }

  /** The built-in example, for trying the engine without any setup at all. */
  async useSample(target?: AuthoringTarget): Promise<{ playerCharacterId: string; opening: string }> {
    const claim = this.claimAuthoring('sample', target);
    try {
      const world = await this.authoringWorld(claim, target, 'Saint Verrow');
      await seedWorld(world);
      await world.chronicle.setMeta('worldTitle', 'Saint Verrow');
      return {
        playerCharacterId: (await world.session.get()).playerCharacterId,
        opening: await proposeOpening(world),
      };
    } finally {
      claim.release();
    }
  }

  /**
   * Installs one of the shipped original worlds and returns the story to bind to.
   *
   * Unlike every other route in this service, this one creates *several* stories
   * — one per scenario in the pack — because the canon is shared and the
   * scenarios are chronicle overlays on top of it (see `packs/apply.ts`). That
   * makes the return value load-bearing: the caller must rebind its
   * `CurrentStory` to `storyId`, or the next request resolves against whichever
   * story the file happened to open with rather than the scenario the player
   * just chose.
   *
   * Warnings are returned rather than thrown. A shipped pack should produce none
   * — `test/packs.test.ts` asserts exactly that for every registered pack — so
   * anything here means a pack regressed, and the player is better served by a
   * playable world plus a note than by a failed setup.
   */
  async usePack(
    packId: string,
    scenarioId?: string,
    target?: AuthoringTarget,
  ): Promise<{
    storyId: StoryId;
    scenarioId: string;
    title: string;
    playerCharacterId: string;
    opening: string;
    scenarios: Array<{ id: string; title: string; storyId: StoryId }>;
    warnings: string[];
  }> {
    const pack = packById(packId);
    if (!pack) throw new Error(`no such world pack: ${packId}`);

    const claim = this.claimAuthoring('pack', target);
    let world: World;
    let result: Awaited<ReturnType<typeof installPack>>;
    try {
      world = await this.authoringWorld(claim, target, pack.title);
      result = await installPack(this.db, world, pack);
    } finally {
      claim.release();
    }
    if (!result.scenarios.length) throw new Error(`${packId} installed no playable scenario`);

    const chosen = scenarioId ? result.scenarios.find((s) => s.id === scenarioId) : result.scenarios[0];
    if (!chosen) throw new Error(`${packId} has no scenario "${scenarioId}"`);

    // `proposeOpening` reads the *current* story, and this service's world is
    // still bound to whatever the file opened with — not to the scenario just
    // chosen. Resolve the opening against the scenario's own story so the first
    // line describes the scene the player is about to be in.
    const scenarioWorld = await world.withStory(chosen.storyId);
    // Every scenario installs as its own story, and the last one written would
    // otherwise count as the most recently played: the story a page reload or an
    // MCP client opens, with a protagonist the player did not pick.
    await scenarioWorld.session.set({});
    return {
      storyId: chosen.storyId,
      scenarioId: chosen.id,
      title: pack.title,
      playerCharacterId: chosen.playerCharacterId,
      opening: chosen.opening || (await proposeOpening(scenarioWorld)),
      scenarios: result.scenarios.map((s) => ({ id: s.id, title: s.title, storyId: s.storyId })),
      warnings: result.warnings,
    };
  }

  /** The shipped worlds, for the picker. Static data; no world access needed. */
  packs(): PackSummary[] {
    return packSummaries();
  }

  /**
   * Wipes a save so the wizard can be run again. Canon included: this is a
   * reset of the whole file, not of one story — under multi-story that is a
   * meaningfully different (and more destructive) operation than "delete this
   * story", which the save browser offers as a separate, less destructive
   * action.
   *
   * Returns the id of the single story the file is left holding, because that
   * is not necessarily the story the caller was on: every previous story row is
   * dropped and one blank story is created to replace them. A caller holding a
   * `CurrentStory` must rebind to this id or its next `world()` resolves against
   * a story that no longer exists.
   */
  /**
   * Wipes one story, leaving canon and every other story alone.
   *
   * This is half of what the SQLite `reset()` did, and the half a *player* wants:
   * "start this story over". The other half — rebuilding canon — is
   * `rebuildCanon` below, and separating them is the whole point of the
   * user/system split.
   *
   * One DELETE. Every story-scoped table declares
   * `REFERENCES stories(id) ON DELETE CASCADE`, so the database does the sweep
   * that the SQLite version did by hand from a 17-table list — the list that
   * silently omitted `illustrations` (found when the integrity checker turned up
   * three portraits still pointing at `char:brother-anselm` after `entities` had
   * been emptied) and then `stories` itself. A table added later is covered
   * automatically.
   *
   * A replacement story is created so the caller has somewhere to land, reading
   * the same canon worlds the old one did.
   *
   * `target` is the request's own story and user, as for the authoring methods
   * (see `AuthoringTarget`). Without it the service's getter decides, which in
   * `serve-pg` is the most recently played story on the whole instance: a
   * signed-in reset through that path deleted whichever book somebody else had
   * just played. The owner is checked again here, under the story's row lock,
   * and the replacement is theirs.
   */
  async resetMyStory(target?: AuthoringTarget): Promise<StoryId> {
    const world = target?.world ?? (await this.getWorld());
    const user = target?.user ?? null;
    const worldIds = world.sources.map((src) => src.worldId);

    return this.db.tx(async (client) => {
      if (user) {
        const { rows } = await client.query<{ owner_user_id: string | null }>(
          `SELECT owner_user_id FROM stories WHERE id = $1 FOR UPDATE`,
          [world.storyId],
        );
        if (!rows[0]) throw new Error(`no story ${world.storyId}`);
        if (rows[0].owner_user_id !== user.id) throw new Error(`story ${world.storyId} does not belong to this user`);
      }
      // Created before the delete, so a failure leaves the old story intact
      // rather than leaving the library with nothing to open.
      const fresh = await createStory(client, { title: '', worldIds, ...(user ? { ownerUserId: user.id } : {}) });
      await client.query(`DELETE FROM stories WHERE id = $1`, [world.storyId]);
      return fresh.id;
    });
  }

  /**
   * Refuses, before anything is spent, an authoring request into a canon world
   * the caller may only read.
   *
   * `ensureCanonWorldFor` makes the same check under the story lock and is the
   * one that counts. This one exists so a refusal costs nothing: a custom world
   * pays for a model call before it resolves where to write, and an ingest would
   * otherwise start a job that can only fail.
   */
  async assertMayAuthor(target: AuthoringTarget): Promise<void> {
    const worldId = target.world.sources[0]?.worldId;
    if (target.user && worldId !== undefined) await assertWorldAccess(this.db, target.user, worldId, 'ingest');
  }

  /**
   * Empties a canon world so the wizard can rebuild it, leaving every story alone.
   *
   * The system half of the old `reset()`. Under SQLite this was impossible: canon
   * and stories lived in one file and the only whole-world rebuild deleted both,
   * which is why "refresh a world" did not exist as a feature. Here the play role
   * cannot even reach these tables — this runs as `fabulist_ingest`.
   *
   * Stories that read the world keep their chronicle and their prose. They will
   * reference canon ids that no longer resolve until the world is re-ingested,
   * which `checkIntegrity` reports honestly rather than hiding; that is the
   * correct behaviour for "the source material is being rebuilt underneath you",
   * and it is recoverable, where deleting somebody's novel is not.
   */
  async rebuildCanon(worldId?: number): Promise<{ worldId: number; entities: number; edges: number }> {
    const world = await this.getWorld();
    const target = worldId ?? world.sources[0]?.worldId;
    if (target === undefined) throw new Error('rebuildCanon: no canon world to rebuild');

    return this.db.tx(async (client) => {
      const before = await client.query<{ entities: string; edges: string }>(
        `SELECT
           (SELECT count(*) FROM canon_entities WHERE world_id = $1) entities,
           (SELECT count(*) FROM canon_edges WHERE world_id = $1) edges`,
        [target],
      );
      // Ordered so nothing references a row that is already gone. `ingest_pages`
      // goes too: keeping it would make the next ingest think every page was
      // already read and skip the expensive Pass B it needs to redo.
      for (const table of ['canon_edges', 'canon_sheets', 'canon_entities', 'ingest_pages', 'world_meta']) {
        await client.query(`DELETE FROM ${table} WHERE world_id = $1`, [target]);
      }
      await client.query(
        `UPDATE worlds SET title = '', ingest_context = '{}'::jsonb, revision_watermark = '', last_refreshed_at = NULL
           WHERE id = $1`,
        [target],
      );
      await client.query(`DELETE FROM world_sources WHERE world_id = $1`, [target]);
      return {
        worldId: target,
        entities: Number(before.rows[0]?.entities ?? 0),
        edges: Number(before.rows[0]?.edges ?? 0),
      };
    });
  }

  /** The canon world this service writes to; thrown rather than guessed. */
  private requireWorldId(world: World): number {
    const id = world.sources[0]?.worldId;
    if (id === undefined) {
      throw new Error('this story has no canon world; ingest needs a world to write into');
    }
    return id;
  }

  /**
   * A claim for canon-authoring work, taken on the target's story (and world,
   * if already bound) immediately — synchronously, before the caller starts a
   * job or spends anything — so a second request for the same story is refused
   * at the door. With no target the world is not known yet; `authoringWorld`
   * takes the claim once it has resolved one.
   */
  private claimAuthoring(kind: string, target: AuthoringTarget | undefined): AuthoringClaim {
    const claim = new AuthoringClaim(this.authoring, kind);
    if (target) claim.take(target.world);
    return claim;
  }

  /**
   * The world to author into — the request's own (`target`), else this
   * service's current one — bound to a canon world if it has none yet, and
   * claimed for `claim`'s lifetime.
   *
   * Every route below that *creates* canon goes through this rather than
   * `getWorld()` directly. A brand-new story has no `story_sources` row (see
   * `createStory`), and the stores refuse to pick a world for it: an ingest
   * failed on its first line, `setMeta('worldTitle')`, and an authored world on
   * its last, after the model had already been paid to invent one. Both read
   * "no world for story …" and neither was recoverable from the wizard, which
   * cannot retry a step.
   *
   * Deliberately the only place in the service that resolves a world this way.
   * Reading canon must keep answering "nothing", because a story with no
   * sources on a populated instance is a library problem — pick a world — and
   * binding one behind the player's back would answer it wrongly. Writing canon
   * is the one act that genuinely needs somewhere to put it.
   *
   * The returned `World` is re-resolved when the binding changed it: `World`
   * reads `story_sources` once, when it builds its stores, so the instance
   * captured before the binding would still carry an empty source list.
   *
   * Ownership is checked on every call, bound or not, inside
   * `ensureCanonWorldFor` under the story's row lock — not only on the path that
   * binds, since writing canon into another user's already-bound story is the
   * same trespass with one step fewer.
   */
  private async authoringWorld(claim: AuthoringClaim, target: AuthoringTarget | undefined, title = ''): Promise<World> {
    const world = target?.world ?? (await this.getWorld());
    claim.take(world);
    await ensureCanonWorldFor(this.db, world.storyId, { title, user: target?.user ?? null });
    // Always re-resolved, now on this service's own pool: that also covers the
    // "binding changed the sources" case above, and it is what puts the canon,
    // `world_meta` and `ingest_pages` writes that follow on the ingest role.
    const bound = await this.onOwnPool(world);
    // The story was claimed above; this adds the world it was just bound to.
    claim.take(bound);
    return bound;
  }

  /**
   * The same story and crypto, with every store on this service's pool.
   *
   * The `World` a request hands in (or `getWorld()` returns) is built on the
   * play pool, and `fabulist_play` has no write grant on canon, `world_meta`
   * or `ingest_pages` — so authoring through it would be refused the moment
   * roles are enforced. This service's `db` is the ingest pool (`serve-pg`).
   */
  private onOwnPool(world: World): Promise<World> {
    return World.forStory(this.db, world.storyId, world.illustrations.imagesDir, world.crypto);
  }
}
