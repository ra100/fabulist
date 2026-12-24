/**
 * The turn loop. See DESIGN.md §4.
 *
 * A plain state machine, deliberately. The sequence is fixed and known, so an
 * agent framework would only cost debuggability.
 *
 * Integrity runs before Referee on purpose: there is no point adjudicating
 * whether an act is physically possible if the character would never attempt it,
 * and it is the cheapest call in the loop.
 */
import { randomUUID } from 'node:crypto';
import { StoryActivity } from '../application/activity.ts';
import type {
  Delta,
  EntityId,
  Frame,
  IntegrityVerdict,
  Interrupt,
  LintReport,
  RefereeVerdict,
  SessionState,
  StoryId,
  Turn,
  TurnMeta,
} from '../domain/types.ts';
import { inputBudget } from '../frame/budget.ts';
import type { FrameContext } from '../frame/builders-pg.ts';
import { tokenizerFor } from '../frame/tokenizer.ts';
import { deepenOnDemand, deepenTargets, type DepthMode, type PassBExtractor } from '../ingest/depth-pg.ts';
import type { PageSource } from '../ingest/client.ts';
import type { CompletionRequest, Provider, Registry } from '../providers/provider.ts';
import { World } from '../store/index-pg.ts';
import type { Db } from '../db/pg.ts';
import { createDirective, directiveNote, directiveText } from '../application/directives.ts';
import { postgresDirectiveRepository } from '../application/directives-pg.ts';
import { recordAuthoringCheckpoint } from './history-pg.ts';
import { loadFrameData, type FrameData } from '../frame/builders-pg.ts';
import { commitTurn, type CommitResult } from './commit-pg.ts';
import { Compactor } from './compact-pg.ts';
import { fingerprintFrameInput } from './frame-fingerprint.ts';
import { narrationOutputReserve } from './narration-budget.ts';
import {
  agentDelta,
  buildNarratorPrompt,
  classify,
  type DirectorPlan,
  direct,
  extract,
  integrity,
  jevFastCheck,
  narrate,
  spawnUpserts,
  referee,
  type RoleDeps,
  suggestOptions,
} from './roles-pg.ts';
import type { ValidationResult } from './validate-pg.ts';
import { providerErrorFields, type ProviderCallTelemetry } from './provider-telemetry.ts';

/** Per-role output reservations; narration scales with its configured word target. */
const OUTPUT_RESERVE: Record<string, number> = {
  classify: 256,
  integrity: 384,
  referee: 512,
  director: 384,
  extract: 1536,
};

export interface ProseGate {
  lint(text: string): LintReport;
  /** Optional rewrite when lint trips. Omitted means lint-only. `provider` is this call's `humanize` provider. */
  rewrite?: (text: string, report: LintReport, provider: Provider) => Promise<string>;
}

export interface DeepeningConfig {
  client: PageSource;
  target: DepthMode;
  wiki?: string;
  extractor?: PassBExtractor;
  /** Use the existing scene-advance boundary to warm a few likely next nodes. */
  predeepenBetweenScenes?: boolean;
  predeepenLimit?: number;
}

export type DeepeningResolver =
  | DeepeningConfig
  | ((world: World) => DeepeningConfig | null | undefined | Promise<DeepeningConfig | null | undefined>);

export interface EngineOptions {
  world: World | (() => World | Promise<World>);
  /**
   * The pool, needed to *start* a transaction.
   *
   * A `World` holds a `Queryable`, which may itself already be a transaction
   * client and cannot begin another — so `commitDelta` needs the pool rather than
   * the world. See `commit-pg.ts` for why every statement in the delta commit has
   * to ride one checked-out client.
   */
  db: Db;
  /** Ingest-capable pool for JIT source-data writes. Defaults to `db` in tests. */
  ingestDb?: Db;
  providers: Registry;
  /**
   * Optional source-data access for play-time JIT deepening. Omitted for sample
   * or custom worlds; wiki-ingested worlds wire it from their stored ingest
   * context at serve time.
   */
  deepening?: DeepeningResolver;
  proseGate?: ProseGate;
  /** Called when the integrity gate stops the turn, before anything is committed. */
  onInterrupt?: (interrupt: Interrupt) => void;
  /** Scenes per chapter for automatic compaction. */
  chapterSize?: number;
  /** Disable automatic compaction on scene advance. */
  autoCompact?: boolean;
}

export type TurnOutcome =
  | { kind: 'narrated'; turn: Turn; prose: string; delta: Delta; commit: CommitResult; validation: ValidationResult }
  | { kind: 'interrupted'; interrupt: Interrupt; distance: string; reasoning: string }
  | { kind: 'blocked'; reason: string; validation: ValidationResult }
  | { kind: 'answered'; text: string }
  /**
   * Everything through Direct ran and agreed on a beat, but no Narrator role
   * wrote it — `narrateExternally` was set. `resumeToken` identifies the
   * pending state for `Engine.commitExternalNarration`; `system`/`user` are
   * exactly what this engine's own `narrate()` would have sent a provider
   * (see `roles.ts`'s `buildNarratorPrompt`), so an external caller renders
   * from the identical material rather than a paraphrase of it.
   */
  | { kind: 'awaiting-narration'; resumeToken: string; system: string; user: string; maxTokens: number };

export interface TakeTurnOptions {
  /** Set when the player answered an interrupt with 'override' or 'establish-break'. */
  overrideIntegrity?: boolean;
  /** Force the acting character; defaults to the player character. */
  actorId?: EntityId;
  /**
   * Receives narration as it arrives. Only the narrator streams; the mechanical
   * roles return structured output, where a partial result is worthless.
   */
  onToken?: (chunk: string) => void;
  /** Called once the gates have passed, so the UI can stop saying "thinking". */
  onStage?: (stage: string) => void;
  /** Receives privacy-safe timing data for each text-provider attempt. */
  onProviderCall?: (call: ProviderCallTelemetry) => void;
  /**
   * Stop after Direct and return `{ kind: 'awaiting-narration' }` instead of
   * calling this engine's own Narrator role. For a caller — the MCP tool
   * path — whose whole point is that the *calling* model writes the prose,
   * at zero cost to this engine's own configured provider. Every gate before
   * Narrate (integrity, referee, director) still runs here, unchanged: the
   * parts of the loop that keep the world consistent are not optional just
   * because prose-writing moved elsewhere.
   */
  narrateExternally?: boolean;
  /**
   * Overrides the captured `getWorld()` for this one call — the seam
   * `src/server/api.ts` uses to run a turn against *this request's own*
   * per-user story (`currentStory.worldFor(user, ...)`) rather than
   * whichever world this `Engine` happened to be constructed with. Omitted
   * means the legacy captured-getter behaviour: every caller from before
   * per-user stories existed keeps working unchanged, including every test
   * in `test/engine.test.ts`.
   */
  world?: World;
  /** This call's text providers (the caller's key, the server's, or mock); omitted uses the engine's own. */
  providers?: Registry;
}

export interface RenderedProseRegeneration {
  turn: Turn;
  session: SessionState;
  frameFingerprint: string;
  prose: string;
  calls: TurnMeta['providerCalls'];
  lint: LintReport | null;
}

interface ProseRegenerationFrame {
  turn: Turn;
  session: SessionState;
  data: FrameData;
  fingerprint: string;
}

/**
 * State a turn needs to resume from once external prose comes back —
 * everything computed before Narrate that `commitExternalNarration` would
 * otherwise have to recompute (wasting the calls already made, and risking a
 * second integrity/referee run disagreeing with the first). Kept in-memory,
 * per `Engine` instance: MCP tool calls hit the same long-lived server
 * process this engine already lives in (see `src/mcp/`), so there is no
 * cross-process state to reconstruct, only a short window between "here is
 * the frame" and "here is the prose" within one conversation.
 */
interface PendingNarration {
  storyId: StoryId;
  rawInput: string;
  actorId: EntityId;
  intent: Awaited<ReturnType<typeof classify>>;
  integrityVerdict: IntegrityVerdict | null;
  refereeVerdict: RefereeVerdict;
  plan: DirectorPlan;
  agreedBeat: string;
  overrideIntegrity: boolean;
  calls: TurnMeta['providerCalls'];
  frames: Record<string, Frame>;
  createdAt: number;
}

/** Ten minutes: long enough for a chat client's own model to write a reply, short enough that an abandoned turn does not accumulate forever. */
const PENDING_NARRATION_TTL_MS = 10 * 60 * 1000;

export class Engine {
  /**
   * A getter, not a resolved `World`. `serve.ts` holds one `Engine` for the
   * process lifetime, but which story is "current" can change under it — a
   * save switch, a story switch — without a restart. Capturing a `World` once
   * here would mean every later turn silently keeps playing whichever story
   * was current when the server started; this mirrors the fix already
   * applied to `SetupPlanner` for exactly the same reason, one level up.
   * Resolved once per `takeTurn` call (not per internal step) so a single
   * turn is never split across two different stories mid-flight.
   */
  private getWorld: () => World | Promise<World>;
  private db: Db;
  private ingestDb: Db;
  private providers: Registry;
  private deepening: DeepeningResolver | undefined;
  private proseGate: ProseGate | undefined;
  private onInterrupt: ((i: Interrupt) => void) | undefined;
  private chapterSize: number | undefined;
  private autoCompact: boolean;
  /** See `PendingNarration`. Keyed by `resumeToken`, a random id — not the turn's own eventual id, which does not exist until commit. */
  private pending = new Map<string, PendingNarration>();
  readonly activity = new StoryActivity();

  constructor(opts: EngineOptions) {
    this.getWorld = typeof opts.world === 'function' ? opts.world : () => opts.world as World;
    this.db = opts.db;
    this.ingestDb = opts.ingestDb ?? opts.db;
    this.providers = opts.providers;
    this.deepening = opts.deepening;
    this.proseGate = opts.proseGate;
    this.onInterrupt = opts.onInterrupt;
    this.autoCompact = opts.autoCompact !== false;
    this.chapterSize = opts.chapterSize;
  }

  /** The registry roles resolve from; MCP reads it per request to report who keeps the world. */
  get registry(): Registry {
    return this.providers;
  }

  /** The registry a call runs on: the caller's, else this engine's default. */
  registryFor(providers?: Registry): Registry {
    return providers ?? this.registry;
  }

  /** Built per call so a per-request registry, and a live profile swap, reach compaction. */
  compaction(providers?: Registry): Compactor {
    return new Compactor({
      provider: this.registryFor(providers).get('summarize'),
      ...(this.chapterSize === undefined ? {} : { chapterSize: this.chapterSize }),
    });
  }

  /** The post-commit compaction of a turn, for a scene-closing commit made outside `takeTurn` (a recommit). */
  async sceneClosed(world: World, scene: number, providers?: Registry): Promise<void> {
    if (this.autoCompact) await this.compaction(providers).onSceneClosed(world, scene);
  }

  /** Compatibility aggregate. Prefer `activity.isBusy(storyId)` for request-scoped status. */
  get busy(): boolean {
    return this.activity.busy;
  }

  /**
   * The role dependency bundle for one turn.
   *
   * `session` and `data` are passed in rather than read here, because a turn must
   * see one consistent world: if each role re-read the session, a scene advance
   * committed by a concurrent request would land halfway through and the Narrator
   * would render against a different scene than the Referee adjudicated.
   */
  private deps(
    world: World,
    session: SessionState,
    data: FrameData,
    calls: TurnMeta['providerCalls'],
    frames: Record<string, Frame>,
    providers: Registry,
    onProviderCall?: (call: ProviderCallTelemetry) => void,
  ): RoleDeps {
    return {
      world,
      data,
      recordFrame: (role, frame) => {
        frames[role] = frame;
      },
      provider: (role) => providers.get(role),
      optionalProvider: (role) => providers.getOptional?.(role),
      ctx: (role, extra) => this.frameContext(world, session, role, providers.get(role), extra),
      log: (role, provider, model, tokensIn, tokensOut) => {
        calls.push({ role, provider, model, tokensIn, tokensOut });
      },
      onProviderCall,
    };
  }

  private frameContext(
    world: World,
    session: SessionState,
    role: string,
    provider: Provider,
    extra?: Partial<FrameContext>,
  ): FrameContext {
    const caps = provider.capabilities;
    const reserve =
      role === 'narrate' ? narrationOutputReserve(session.style.sceneTarget) : (OUTPUT_RESERVE[role] ?? 512);
    return {
      world,
      session,
      tokenizer: tokenizerFor(caps.charsPerToken),
      budget: inputBudget(caps.contextWindow, reserve),
      ...extra,
    };
  }

  private async deepeningConfig(world: World): Promise<DeepeningConfig | null> {
    if (!this.deepening) return null;
    return typeof this.deepening === 'function' ? ((await this.deepening(world)) ?? null) : this.deepening;
  }

  private async deepeningWorldFor(world: World): Promise<World> {
    // Same imagesDir and crypto: an encrypted story's emergent depth write needs its key.
    return this.ingestDb === this.db
      ? world
      : await World.forStory(this.ingestDb, world.storyId, world.illustrations.imagesDir, world.crypto);
  }

  private async deepenLocationIfNeeded(
    world: World,
    locationId: EntityId | null | undefined,
    onStage?: (stage: string) => void,
  ): Promise<void> {
    if (!locationId) return;
    const config = await this.deepeningConfig(world);
    if (!config) return;
    const before = await world.graph.get(locationId);
    try {
      onStage?.('reading location details');
      const depthWorld = await this.deepeningWorldFor(world);
      await deepenOnDemand(this.ingestDb, depthWorld, locationId, config.target, config);
    } catch (err) {
      const label = before ? `${before.name} (${before.id})` : locationId;
      throw new Error(
        `could not deepen ${label} before the turn: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
        },
      );
    }
  }

  private async predeepenForSceneAdvance(world: World, onStage?: (stage: string) => void): Promise<void> {
    const config = await this.deepeningConfig(world);
    if (!config?.predeepenBetweenScenes) return;
    const targets = await deepenTargets(world, config.target, config.predeepenLimit ?? 3);
    if (!targets.length) return;
    onStage?.('reading ahead');
    for (const target of targets) {
      try {
        const depthWorld = await this.deepeningWorldFor(world);
        await deepenOnDemand(this.ingestDb, depthWorld, target.id, config.target, config);
      } catch (err) {
        throw new Error(
          `could not pre-deepen ${target.name} (${target.id}) before the scene advance: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { cause: err },
        );
      }
    }
  }

  async session(): Promise<SessionState> {
    return (await this.getWorld()).session.get();
  }

  /**
   * One player turn. Returns without committing anything when the integrity gate
   * interrupts, so the player's answer decides what happens.
   *
   * Resolves `world` exactly once, before the first gate, and passes that same
   * reference through every step — a switch requested mid-turn is expected to
   * see `busy` and wait, not race a commit against a story that changed underneath it.
   * `opts.world`, when given, is that resolution — see its own doc comment on
   * `TakeTurnOptions` for why a per-request override exists at all.
   */
  async takeTurn(rawInput: string, opts: TakeTurnOptions = {}): Promise<TurnOutcome> {
    const activity = this.activity.begin();
    try {
      const world = opts.world ?? (await this.getWorld());
      activity.scope(world.storyId);
      return await this.takeTurnOn(world, rawInput, opts);
    } finally {
      activity.end();
    }
  }

  private async takeTurnOn(world: World, rawInput: string, opts: TakeTurnOptions): Promise<TurnOutcome> {
    const calls: TurnMeta['providerCalls'] = [];
    const frames: Record<string, Frame> = {};
    // One read of the session and one load of the world snapshot for the whole
    // turn. Every role and every frame below is built from these, so five frames
    // cost one fetch rather than five — see `frame/builders-pg.ts`.
    const session = await world.session.get();
    await this.deepenLocationIfNeeded(world, session.currentLocationId, opts.onStage);
    const data = await loadFrameData(world, session);
    const providers = this.registryFor(opts.providers);
    const deps = this.deps(world, session, data, calls, frames, providers, opts.onProviderCall);
    const actorId = opts.actorId ?? session.playerCharacterId;

    // 1. CLASSIFY
    opts.onStage?.('reading your input');
    const intent = await classify(deps, rawInput, actorId);

    if (intent.class === 'meta-query') {
      return { kind: 'answered', text: await this.answerMetaQuery(world, session, rawInput) };
    }
    // Out-of-character steering is an instruction to the storyteller, not something
    // the character does: record it and play nothing.
    if (intent.class === 'ooc-directive') {
      return { kind: 'answered', text: await this.recordDirective(world, rawInput) };
    }

    // 2. Optional Jev clear-case checks. The full role routes remain authoritative
    // fallbacks whenever Jev is unclear, costly, unsafe, malformed, or unavailable.
    const jevVerdicts = await jevFastCheck(
      deps,
      rawInput,
      actorId,
      (intent.class === 'action' || intent.class === 'dialogue') && !opts.overrideIntegrity,
    );

    // 3. INTEGRITY. Cheapest gate, so it runs first and fails fast.
    let integrityVerdict = null;
    if (intent.class === 'action' || intent.class === 'dialogue') {
      opts.onStage?.('checking it against your character');
      integrityVerdict = await integrity(deps, rawInput, actorId, jevVerdicts.integrity === true);
      if (integrityVerdict.interrupt && !opts.overrideIntegrity) {
        this.onInterrupt?.(integrityVerdict.interrupt);
        return {
          kind: 'interrupted',
          interrupt: integrityVerdict.interrupt,
          distance: integrityVerdict.distance,
          reasoning: integrityVerdict.reasoning,
        };
      }
    }

    // 4-5. REFEREE + DIRECT. They read the same snapshot and do not depend on
    // each other, so overlap the two model calls after integrity passes.
    opts.onStage?.('checking it against the world');
    const refereePromise = referee(deps, rawInput, jevVerdicts.referee === true);
    opts.onStage?.('deciding what happens');
    const planPromise = direct(deps, rawInput);
    const [refereeVerdict, plan] = await Promise.all([refereePromise, planPromise]);
    // The agreed beat is the boundary: everything below this line renders, it
    // does not decide. Passing resistance in as narration guidance is how the
    // 'stretch' tier stays in-fiction instead of becoming a system message.
    const agreedBeat = [
      `ruling: ${refereeVerdict.ruling}${refereeVerdict.cost ? ` (cost: ${refereeVerdict.cost})` : ''}`,
      refereeVerdict.reasoning && `referee: ${refereeVerdict.reasoning}`,
      `gm move: ${plan.move}`,
      `beat: ${plan.beat}`,
      integrityVerdict && integrityVerdict.distance === 'stretch'
        ? `The act is a stretch for this character. Show them feeling the weight of it in the prose; do not stop them.`
        : '',
      integrityVerdict && integrityVerdict.distance === 'off-key'
        ? `This sits badly with who they are. Give the world or their own body some resistance, in fiction.`
        : '',
      opts.overrideIntegrity
        ? `The author has deliberately broken this character's vow. Play the fallout straight.`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    // 6. NARRATE
    if (opts.narrateExternally) {
      opts.onStage?.('awaiting narration');
      const resumeToken = randomUUID();
      this.pending.set(resumeToken, {
        storyId: world.storyId,
        rawInput,
        actorId,
        intent,
        integrityVerdict,
        refereeVerdict,
        plan,
        agreedBeat,
        overrideIntegrity: opts.overrideIntegrity ?? false,
        calls,
        frames,
        createdAt: Date.now(),
      });
      this.sweepExpiredPending();
      const { system, user, maxTokens } = buildNarratorPrompt(deps, rawInput, agreedBeat, intent.verbatim);
      return { kind: 'awaiting-narration', resumeToken, system, user, maxTokens };
    }

    opts.onStage?.('writing');
    const prose = await narrate(deps, rawInput, agreedBeat, intent.verbatim, opts.onToken);

    return this.finishTurn({
      world,
      session,
      rawInput,
      actorId,
      intent,
      integrityVerdict,
      refereeVerdict,
      plan,
      overrideIntegrity: opts.overrideIntegrity ?? false,
      prose,
      ownProse: true,
      calls,
      frames,
      deps,
      providers,
      onStage: opts.onStage,
    });
  }

  /**
   * Steps 6b–9, shared by the normal in-process path (`takeTurnOn`, prose
   * from this engine's own Narrator role) and the external-narration resume
   * path (`commitExternalNarration`, prose from whatever wrote it on the
   * other end of an MCP tool call). One implementation, so a future change
   * to the prose gate or the commit sequence cannot apply to one path and
   * not the other by accident.
   */
  private async finishTurn(args: {
    world: World;
    session: SessionState;
    rawInput: string;
    actorId: EntityId;
    intent: Awaited<ReturnType<typeof classify>>;
    integrityVerdict: IntegrityVerdict | null;
    refereeVerdict: RefereeVerdict;
    plan: DirectorPlan;
    overrideIntegrity: boolean;
    prose: string;
    /** True when this engine's Narrator wrote `prose`, rather than an MCP client. */
    ownProse?: boolean;
    calls: TurnMeta['providerCalls'];
    frames: Record<string, Frame>;
    deps: RoleDeps;
    providers: Registry;
    onStage?: (stage: string) => void;
    agentWorld?: unknown;
  }): Promise<TurnOutcome> {
    const {
      world,
      session,
      rawInput,
      actorId,
      intent,
      integrityVerdict,
      refereeVerdict,
      plan,
      overrideIntegrity,
      deps,
    } = args;
    let prose = args.prose;

    // 6b. PROSE GATE. Deterministic lint first; the model only runs if it trips.
    let lint: LintReport | null = null;
    if (this.proseGate) {
      lint = this.proseGate.lint(prose);
      // Only prose this engine wrote itself is worth rewriting: polished input is kept
      // as the player wrote it, and external prose belongs to whoever wrote it.
      if (lint.tripped && args.ownProse && !intent.verbatim) {
        prose = await this.rewriteTells(deps, prose, lint);
        lint = this.proseGate.lint(prose);
      }
    }

    if (!prose.trim()) {
      throw new Error('prose became empty before commit; nothing was committed');
    }

    // Referee spawns are committed with the delta, so a failed or blocked turn
    // leaves no partial world state, and the extractor is told their ids.
    const spawned = await spawnUpserts(world, refereeVerdict.spawn);

    // 7-8. EXTRACT + VALIDATE
    args.onStage?.('recording what changed');
    const { delta, validation } =
      args.agentWorld === undefined
        ? await extract(deps, prose, rawInput, spawned)
        : await agentDelta(world, args.agentWorld, prose, spawned);
    if (!validation.ok) {
      // Surfaced, not silently dropped: a discarded delta is how the graph and
      // the prose drift apart.
      return { kind: 'blocked', reason: 'delta failed validation', validation };
    }

    // A vow break the player authorised must be recorded even if extraction
    // missed it, or the most consequential beat in the story vanishes.
    if (overrideIntegrity && integrityVerdict?.violatedVows.length) {
      for (const vowId of integrityVerdict.violatedVows) {
        if (!delta.vowBreaks.some((v) => v.vowId === vowId)) {
          delta.vowBreaks.push({ entityId: actorId, vowId });
        }
      }
    }
    if (delta.sceneAdvance) {
      await this.predeepenForSceneAdvance(world, args.onStage);
    }

    const meta: TurnMeta = {
      integrity: integrityVerdict,
      referee: refereeVerdict,
      move: plan.move,
      threadId: plan.threadId,
      frameLog: args.frames.narrate?.log ?? null,
      frames: Object.fromEntries(Object.entries(args.frames).map(([role, frame]) => [role, frame.log])),
      lint,
      providerCalls: args.calls,
    };

    // 9. COMMIT. Delta, prose record, turn number, session advance, and thread
    // tension are one story-serialised transaction.
    const { commit, turn } = await commitTurn(this.db, world, {
      rawInput,
      intent,
      delta,
      bookProse: prose,
      meta,
      threadId: plan.threadId,
      origin: args.agentWorld === undefined ? 'turn:server' : 'turn:agent',
    });

    // Compaction is derived data and runs only after the authoritative turn
    // transaction succeeds.
    if (this.autoCompact && delta.sceneAdvance) {
      await this.compaction(args.providers).onSceneClosed(world, session.scene);
    }

    return { kind: 'narrated', turn, prose, delta, commit, validation };
  }

  /**
   * The gate's model pass, logged like any other call. The turn already has usable
   * prose, so a failed rewrite keeps that instead of losing the turn.
   */
  private async rewriteTells(deps: RoleDeps, prose: string, lint: LintReport): Promise<string> {
    if (!this.proseGate?.rewrite) return prose;
    const provider = deps.provider('humanize');
    const started = Date.now();
    let sent: CompletionRequest | undefined;
    const metered: Provider = {
      id: provider.id,
      model: provider.model,
      capabilities: provider.capabilities,
      complete: async (req) => {
        sent = req;
        const res = await provider.complete(req);
        deps.log('humanize', provider.id, res.model, res.tokensIn, res.tokensOut);
        deps.onProviderCall?.({
          role: 'humanize',
          provider: provider.id,
          model: res.model,
          tokensIn: res.tokensIn,
          tokensOut: res.tokensOut,
          durationMs: Date.now() - started,
          ok: true,
        });
        return res;
      },
    };
    try {
      return await this.proseGate.rewrite(prose, lint, metered);
    } catch (err) {
      deps.onProviderCall?.({
        role: 'humanize',
        provider: provider.id,
        durationMs: Date.now() - started,
        ok: false,
        ...providerErrorFields(err, sent),
      });
      return prose;
    }
  }

  /** Expired pending narrations are dropped lazily, on the next write to `pending`, rather than on a timer — no interval to leak if an `Engine` is ever discarded. */
  private sweepExpiredPending(): void {
    const cutoff = Date.now() - PENDING_NARRATION_TTL_MS;
    for (const [token, p] of this.pending) {
      if (p.createdAt < cutoff) this.pending.delete(token);
    }
  }

  /**
   * Resumes a turn `takeTurn({ narrateExternally: true })` paused before
   * Narrate, given prose written elsewhere — the MCP tool path's whole
   * point (`src/mcp/tools.ts`). Runs exactly the gates a normal turn would
   * have run *after* Narrate (prose gate, extract, validate, commit); every
   * gate before Narrate already ran when the pending state was recorded, and
   * is not re-run here, both to avoid double-charging those calls and
   * because a second run could legitimately disagree with the first (a
   * non-deterministic model call), which would leave the returned frame and
   * the committed delta reasoning about two different verdicts.
   *
   * Throws on an unknown or expired token rather than returning a
   * `TurnOutcome`, since there is no in-fiction meaning for "your turn
   * vanished" — that is a caller bug (a stale token, a second attempt after
   * the ten-minute window) rather than something a player did.
   *
   * `world` mirrors `TakeTurnOptions.world`: the caller's own resolution of
   * which story this belongs to, which for a per-user MCP connection is that
   * user's story rather than whichever one the shared pointer happens to be
   * on. Without it this resolved through `getWorld()`, so every user whose
   * story was not the current shared one hit the story-changed guard below on
   * commit and lost the turn — the guard firing on an unrelated user's switch
   * rather than on a real mismatch.
   */
  async commitExternalNarration(
    resumeToken: string,
    prose: string,
    worldOverride?: World,
    agentWorld?: unknown,
    providers?: Registry,
  ): Promise<TurnOutcome> {
    const pending = this.pending.get(resumeToken);
    if (!pending) throw new Error(`no pending narration for token ${resumeToken} (expired or already resolved)`);
    this.pending.delete(resumeToken);
    let committed = false;

    const activity = this.activity.begin();
    try {
      const world = worldOverride ?? (await this.getWorld());
      activity.scope(world.storyId);
      if (world.storyId !== pending.storyId) {
        // The story switched under this pending turn (a save switch mid-
        // conversation). Committing against the wrong story's graph would be
        // silent corruption, not a recoverable error, so this refuses outright.
        throw new Error('the open story changed since this turn was proposed; nothing was committed');
      }
      // The pending turn's own snapshot is reloaded rather than stored: an
      // external narration may have taken minutes, and committing against a
      // stale view of the world would be worse than paying for one more read.
      const session = await world.session.get();
      const data = await loadFrameData(world, session);
      const registry = this.registryFor(providers);
      const deps = this.deps(world, session, data, pending.calls, pending.frames, registry);
      const outcome = await this.finishTurn({
        world,
        session,
        rawInput: pending.rawInput,
        actorId: pending.actorId,
        intent: pending.intent,
        integrityVerdict: pending.integrityVerdict,
        refereeVerdict: pending.refereeVerdict,
        plan: pending.plan,
        overrideIntegrity: pending.overrideIntegrity,
        prose,
        calls: pending.calls,
        frames: pending.frames,
        deps,
        providers: registry,
        agentWorld,
      });
      committed = outcome.kind === 'narrated';
      return outcome;
    } finally {
      // Nothing was saved, so the same token stays good for another attempt.
      if (!committed) this.pending.set(resumeToken, pending);
      activity.end();
    }
  }

  /**
   * Re-renders a stored turn's prose through the *current* style contract,
   * without touching what happened (DESIGN §7.2). The delta already committed
   * is the boundary: this replays the narrator alone, against the same beat
   * summary the original turn agreed on, so the graph, events and facts are
   * completely untouched — only `bookProse` changes.
   *
   * Refuses a pinned turn outright rather than silently no-op-ing through
   * `setProse`, so a caller gets a reason instead of a passage that quietly
   * never changed.
   *
   * `note` is an optional steering hint ("shorter", "cut the metaphor") folded
   * into the beat the narrator sees, for the common case of "reroll, but fix
   * this one thing" rather than a blind retry hoping for a better roll.
   */
  async renderProseRegeneration(
    turnId: string,
    opts: { note?: string; onToken?: (chunk: string) => void; world?: World; providers?: Registry } = {},
  ): Promise<RenderedProseRegeneration> {
    const world = opts.world ?? (await this.getWorld());
    const { turn, session, data, fingerprint } = await this.proseRegenerationFrame(world, turnId);

    const calls: TurnMeta['providerCalls'] = [];
    // A reroll re-renders one turn, so it needs the same snapshot machinery as a
    // fresh turn: the narrator frame is built from present cast, location and
    // recent prose exactly as before.
    const frames: Record<string, Frame> = {};
    const deps = this.deps(world, session, data, calls, frames, this.registryFor(opts.providers));

    const agreedBeat = [
      turn.meta.referee
        ? `ruling: ${turn.meta.referee.ruling}${turn.meta.referee.cost ? ` (cost: ${turn.meta.referee.cost})` : ''}`
        : '',
      turn.meta.referee?.reasoning ? `referee: ${turn.meta.referee.reasoning}` : '',
      turn.meta.move ? `gm move: ${turn.meta.move}` : '',
      turn.delta?.events.length ? `beat: ${turn.delta.events.map((e) => e.text).join(' ')}` : 'beat: continue',
      turn.meta.integrity?.distance === 'stretch'
        ? `The act is a stretch for this character. Show them feeling the weight of it in the prose; do not stop them.`
        : '',
      turn.meta.integrity?.distance === 'off-key'
        ? `This sits badly with who they are. Give the world or their own body some resistance, in fiction.`
        : '',
      opts.note ? `The author asked for this on the reroll: ${opts.note}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    // The original turn's own verbatim decision doesn't apply to a reroll:
    // the player isn't retyping their input, so there is nothing of theirs to
    // preserve word-for-word here.
    const prose = await narrate(deps, turn.rawInput, agreedBeat, false, opts.onToken);

    let lint: LintReport | null = turn.meta.lint;
    let finalProse = prose;
    if (this.proseGate) {
      lint = this.proseGate.lint(finalProse);
      if (lint.tripped) {
        finalProse = await this.rewriteTells(deps, finalProse, lint);
        lint = this.proseGate.lint(finalProse);
      }
    }

    return { turn, session, frameFingerprint: fingerprint, prose: finalProse, calls, lint };
  }

  async persistProseRegeneration(rendered: RenderedProseRegeneration, world: World): Promise<Turn> {
    const current = await this.proseRegenerationFrame(world, rendered.turn.id);
    if (current.fingerprint !== rendered.frameFingerprint) {
      throw new Error('the turn or story state changed while prose was being rendered; retry');
    }
    await world.chronicle.setProse(current.turn.id, rendered.prose);
    await world.chronicle.appendRerollMeta(current.turn.id, { providerCalls: rendered.calls, lint: rendered.lint });
    return (await world.chronicle.getTurn(current.turn.id))!;
  }

  async regenerateProse(
    turnId: string,
    opts: { note?: string; onToken?: (chunk: string) => void; world?: World; providers?: Registry } = {},
  ): Promise<Turn> {
    const world = opts.world ?? (await this.getWorld());
    const rendered = await this.renderProseRegeneration(turnId, { ...opts, world });
    return this.persistProseRegeneration(rendered, world);
  }

  private async proseRegenerationFrame(world: World, turnId: string): Promise<ProseRegenerationFrame> {
    const turn = await world.chronicle.getTurn(turnId);
    if (!turn) throw new Error(`no turn ${turnId}`);
    if (turn.pinned) throw new Error('this passage is pinned and will not be re-rendered');
    const session = await world.session.get();
    const data = await loadFrameData(world, session);
    return { turn, session, data, fingerprint: narratorFrameFingerprint(turn, session, data) };
  }

  /**
   * Next-step options for the player character, on request. Reads the story and
   * writes nothing: the options go back to the player, who picks one, edits it,
   * or ignores them all, and only what they then send becomes a turn.
   */
  async suggestNext(
    opts: { world?: World; providers?: Registry; onProviderCall?: (call: ProviderCallTelemetry) => void } = {},
  ): Promise<{ options: string[] }> {
    const world = opts.world ?? (await this.getWorld());
    const session = await world.session.get();
    if (!session.playerCharacterId) throw new Error('no player character yet; start the story first');
    const data = await loadFrameData(world, session);
    const deps = this.deps(world, session, data, [], {}, this.registryFor(opts.providers), opts.onProviderCall);
    return { options: await suggestOptions(deps) };
  }

  /** Stores an out-of-character instruction as an active directive and says what it did. */
  private async recordDirective(world: World, rawInput: string): Promise<string> {
    const text = directiveText(rawInput);
    if (!text) return 'Nothing was recorded: say what you want the story to do after "ooc".';
    const { directive, diff } = await recordAuthoringCheckpoint(this.db, world, (transactionWorld) =>
      createDirective(postgresDirectiveRepository(transactionWorld), { text }),
    );
    return directiveNote(directive, diff);
  }

  /** Answers a world question from state without advancing the story. */
  private async answerMetaQuery(world: World, session: SessionState, q: string): Promise<string> {
    const words = q
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3);
    // Searches run together: they are independent and go through the pool, so the
    // whole set costs about one round trip rather than one each.
    const hits = (await Promise.all(words.map((w) => world.graph.search(w, 3)))).flat();
    if (!hits.length) return 'Nothing in the record speaks to that yet.';

    // Dedupe by id, keeping first-seen order. A plain loop rather than a filter
    // with a side effect in it: the searches can return the same entity for
    // several words, and hiding the mutation inside a predicate is exactly the
    // sort of cleverness that reads wrong later.
    const seen = new Set<string>();
    const unique: typeof hits = [];
    for (const e of hits) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      unique.push(e);
      if (unique.length === 4) break;
    }
    // Neighbourhoods and the names they mention, in two batched queries instead of
    // one edge read plus one name lookup per hit.
    const neighbourhoods = await world.graph.neighboursMany(
      unique.map((e) => e.id),
      session.scene,
    );
    const objectIds = [...neighbourhoods.values()].flat().map((n) => n.edge.object);
    const names = await world.graph.getMany(objectIds);

    const lines = unique.map((e) => {
      const rel = (neighbourhoods.get(e.id) ?? [])
        .filter((n) => n.edge.subject === e.id)
        .slice(0, 4)
        .map(
          (n) =>
            `${n.edge.predicate.toLowerCase().replace(/_/g, ' ')} ${names.get(n.edge.object)?.name ?? n.edge.object}`,
        )
        .join(', ');
      return `${e.name} (${e.type}): ${e.summary || 'no summary'}${rel ? `. ${rel}.` : ''}`;
    });
    return lines.join('\n');
  }
}

function narratorFrameFingerprint(turn: Turn, session: SessionState, data: FrameData): string {
  return fingerprintFrameInput({ turn, session, data });
}

