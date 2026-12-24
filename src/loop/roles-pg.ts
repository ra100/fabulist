/**
 * The five roles, Postgres. See DESIGN.md §4 and §9.
 *
 * This file converted almost mechanically, and the reason is `RoleDeps.ctx`: every
 * role already built its frame through that one seam rather than reaching into the
 * world itself. Extending it to also carry the prefetched `FrameData` (see
 * `frame/builders-pg.ts` for why frames are built from a snapshot) means the roles
 * keep their shape — one `ctx()` call, one `build*Frame()` call — and the engine
 * owns loading the data once per turn instead of each role paying for it.
 *
 * The only genuinely async additions are the handful of direct store reads:
 * `classify` resolving target names, and `integrity`/`narrate` fetching the actor's
 * sheet.
 */
import type {
  CoherenceDistance,
  Delta,
  EntityId,
  Frame,
  IntegrityVerdict,
  Intent,
  Interrupt,
  RefereeVerdict,
  SessionState,
  StyleContract,
} from '../domain/types.ts';
import { ACTIVE_THREAD_BUDGET } from '../domain/thread-policy.ts';
import {
  buildDirectorFrame,
  buildExtractFrame,
  buildIntegrityFrame,
  buildNarratorFrame,
  buildRefereeFrame,
  buildSuggestFrame,
  resolvePresentIds,
  type FrameData,
  type FrameContext,
  type SpawnedEntity,
} from '../frame/builders-pg.ts';
import { SOCIAL_PREDICATES } from '../packs/predicates.ts';
import { adaptRequest, extractJson, type CompletionResult, type Provider } from '../providers/provider.ts';
import { spawnId } from './delta-apply.ts';
import type { World } from '../store/index-pg.ts';
import { narrationOutputTokenBudget, narrationWordRange } from './narration-budget.ts';
import { providerErrorFields, type ProviderCallTelemetry } from './provider-telemetry.ts';
import { checkWithJev, type JevFastPathResult } from './jev-fastpath.ts';
import {
  coerceAgentDelta,
  coerceDelta,
  deltaSchema,
  ENTITY_TYPES,
  directorSchema,
  integritySchema,
  intentSchema,
  oneOf,
  refereeSchema,
  suggestSchema,
  validateDelta,
  type ValidationResult,
} from './validate-pg.ts';

export interface RoleDeps {
  world: World;
  provider: (role: string) => Provider;
  optionalProvider?: (role: string) => Provider | undefined;
  ctx: (role: string, extra?: Partial<FrameContext>) => FrameContext;
  /**
   * The turn's prefetched world snapshot, loaded once by the engine.
   *
   * Carried on `deps` rather than passed to each role, so a role signature does
   * not have to change every time a builder needs another slot — and so it is
   * impossible for one role to build its frame from a *different* snapshot than
   * another, which would produce a turn where the Referee and the Narrator
   * disagree about who is in the room.
   */
  data: FrameData;
  recordFrame: (role: string, frame: Frame) => void;
  log: (role: string, provider: string, model: string, tokensIn: number, tokensOut: number) => void;
  onProviderCall?: (call: ProviderCallTelemetry) => void;
}

async function callJson(
  deps: RoleDeps,
  role: string,
  system: string,
  user: string,
  schema: { name: string; schema: Record<string, unknown> },
  retries = 1,
  providerRole = role,
  temperature = 0,
): Promise<unknown> {
  const provider = deps.provider(providerRole);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const messages = [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: user },
    ];
    if (attempt > 0) {
      // Repair prompt. Cheap, and it rescues most malformed replies without a
      // model swap; the alternative is discarding a turn's state entirely.
      messages.push({
        role: 'user' as const,
        content: `Your previous reply could not be parsed as JSON matching the schema. Reply with only the JSON object.`,
      });
    }
    const req = adaptRequest({ messages, role, schema, temperature }, provider.capabilities);
    const started = Date.now();
    let res: CompletionResult;
    try {
      res = await provider.complete(req);
    } catch (err) {
      deps.onProviderCall?.({
        role,
        provider: provider.id,
        durationMs: Date.now() - started,
        ok: false,
        ...providerErrorFields(err, req),
      });
      throw err;
    }
    deps.onProviderCall?.({
      role,
      provider: provider.id,
      model: res.model,
      tokensIn: res.tokensIn,
      tokensOut: res.tokensOut,
      durationMs: Date.now() - started,
      ok: true,
    });
    deps.log(role, provider.id, res.model, res.tokensIn, res.tokensOut);
    try {
      return extractJson(res.text);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`${role}: unparseable response after ${retries + 1} attempts: ${String(lastErr)}`);
}

/** Run the optional Jev check after classification; only ask the character question when Integrity would call a model. */
export async function jevFastCheck(
  deps: RoleDeps,
  rawInput: string,
  actorId: EntityId,
  checkIntegrity: boolean,
): Promise<JevFastPathResult> {
  if (!deps.optionalProvider?.('jev-fastpath')) return {};
  const sheet = await deps.world.cast.get(actorId);
  const strictness = (await deps.world.session.get()).knobs.characterStrictness;
  const integrityApplies = checkIntegrity && !!sheet && sheet.contract.vows.length > 0 && strictness !== 'permissive';
  const refereeFrame = buildRefereeFrame(deps.ctx('referee', { rawInput }), deps.data);
  deps.recordFrame('referee', refereeFrame);
  const integrityFrame = integrityApplies
    ? buildIntegrityFrame(deps.ctx('integrity', { rawInput }), deps.data, actorId)
    : undefined;
  if (integrityFrame) deps.recordFrame('integrity', integrityFrame);
  return checkWithJev(deps, {
    rawInput,
    refereeState: refereeFrame.text,
    ...(integrityFrame ? { integrityState: integrityFrame.text } : {}),
  });
}

// ------------------------------------------------------------------ classify

const CLASSIFY_SYSTEM = `You classify a player's input in a role-play session.
Set class to one of:
- action         the character does something, or tries to
- dialogue       the character speaks
- ooc-directive  the player, not the character, tells the game master how to steer
                 the story ("ooc: slow this down", "make the captain betray us")
- meta-query     the player asks what is true or recorded, and nothing happens
Shorthand like "ask her about the letter" is dialogue or an action, not a query.
When in doubt, choose action.

action restates what they attempt in a short phrase, manner says how, targetNames
lists the people, places or things it is aimed at, and dialogueGist is what they
mean to say, or null.

Set verbatim=true only when the player wrote finished prose in their character's
voice that deserves to appear in the book unchanged. Shorthand and note-form
input is not verbatim.

Reply with JSON only.`;

export async function classify(deps: RoleDeps, rawInput: string, actorId: EntityId): Promise<Intent> {
  const raw = (await callJson(
    deps,
    'classify',
    CLASSIFY_SYSTEM,
    `<player-input>\n${rawInput}\n</player-input>`,
    intentSchema,
  )) as Record<string, unknown>;

  const targetNames = Array.isArray(raw.targetNames) ? raw.targetNames.map(String) : [];
  // Resolved before the synchronous map below, because `resolveName` is a query
  // now. One per distinct named target, which is a handful per turn — and each is
  // the deliberately-exact resolution `GraphStore.resolveName` documents, so these
  // are separate lookups rather than a set-membership test that could be batched.
  const resolvedTargets = new Map<string, string | undefined>();
  for (const n of targetNames) {
    if (resolvedTargets.has(n)) continue;
    resolvedTargets.set(n, (await deps.world.graph.resolveName(n))?.id);
  }
  const targetIds = targetNames
    .map((n) => resolvedTargets.get(n))
    .filter((id): id is string => !!id);

  return {
    class: oneOf(raw.class, ['action', 'dialogue', 'ooc-directive', 'meta-query'], 'action'),
    actorId,
    action: typeof raw.action === 'string' ? raw.action : rawInput.slice(0, 120),
    targetIds,
    manner: typeof raw.manner === 'string' ? raw.manner : '',
    dialogueGist: typeof raw.dialogueGist === 'string' ? raw.dialogueGist : null,
    verbatim: raw.verbatim === true,
  };
}

// ----------------------------------------------------------------- integrity

const INTEGRITY_SYSTEM = `You judge whether an action fits the character taking it.

You are protecting the player's character from being played wrongly, not
policing content. Score the coherence distance:

- in-character:     consistent with the sheet
- stretch:          unusual but reachable; the character would feel it
- off-key:          needs justification the scene has not supplied
- contract-breach:  violates a ranked vow with nothing in the scene compelling it
- incoherent:       no continuity with this character at all

Weigh vow rank: rank 1 is nearly inviolable. A vow already broken constrains
much less. If the scene genuinely compels the act (mortal threat, protecting
someone under the character's own drives), prefer 'stretch' over a breach.

Reply with JSON only.`;

export async function integrity(
  deps: RoleDeps,
  rawInput: string,
  actorId: EntityId,
  jevAccepted = false,
): Promise<IntegrityVerdict> {
  const world = deps.world;
  const sheet = await world.cast.get(actorId);

  // No contract means nothing to check; skip the call entirely rather than
  // paying for a verdict that can only be 'in-character'.
  if (!sheet || sheet.contract.vows.length === 0) {
    return { distance: 'in-character', violatedVows: [], reasoning: 'no contract to check', interrupt: null };
  }

  const strictness = (await world.session.get()).knobs.characterStrictness;
  if (strictness === 'permissive') {
    return { distance: 'in-character', violatedVows: [], reasoning: 'gate disabled', interrupt: null };
  }
  if (jevAccepted) {
    return { distance: 'in-character', violatedVows: [], reasoning: 'Jev clear in-character check', interrupt: null };
  }

  const ctx = deps.ctx('integrity', { rawInput });
  const frame = buildIntegrityFrame(ctx, deps.data, actorId);
  deps.recordFrame('integrity', frame);
  const raw = (await callJson(deps, 'integrity', INTEGRITY_SYSTEM, frame.text, integritySchema)) as Record<
    string,
    unknown
  >;

  const distance = oneOf<CoherenceDistance>(
    raw.distance,
    ['in-character', 'stretch', 'off-key', 'contract-breach', 'incoherent'],
    'in-character',
  );
  const violatedVows = Array.isArray(raw.violatedVowIds)
    ? raw.violatedVowIds.map(String).filter((id) => sheet.contract.vows.some((v) => v.id === id && !v.broken))
    : [];
  const reasoning = typeof raw.reasoning === 'string' ? raw.reasoning : '';

  const interrupt = shouldInterrupt(distance, strictness)
    ? await buildInterrupt(deps, actorId, violatedVows, distance)
    : null;

  return { distance, violatedVows, reasoning, interrupt };
}

/**
 * `strict` (the default) interrupts only on genuine breach, so the interrupt
 * keeps its weight. `iron` also stops on off-key. `coaching` never interrupts
 * and relies on in-fiction resistance instead (DESIGN §5.3).
 */
export function shouldInterrupt(distance: CoherenceDistance, strictness: string): boolean {
  if (strictness === 'permissive' || strictness === 'coaching') return false;
  if (strictness === 'iron') return distance === 'off-key' || distance === 'contract-breach' || distance === 'incoherent';
  return distance === 'contract-breach' || distance === 'incoherent';
}

/**
 * The interrupt is writing, not a UX string. It names the contract, explains
 * why it blocks, and always offers an override — an author must be able to break
 * their own character on purpose.
 */
async function buildInterrupt(
  deps: RoleDeps,
  actorId: EntityId,
  violatedVows: string[],
  distance: CoherenceDistance,
): Promise<Interrupt> {
  const world = deps.world;
  const entity = await world.graph.get(actorId);
  const sheet = await world.cast.getOrBlank(actorId);
  const name = entity?.name ?? actorId;
  const vows = sheet.contract.vows.filter((v) => violatedVows.includes(v.id));
  const vowText = vows.map((v) => v.text).join('; ');

  const message =
    distance === 'incoherent'
      ? `That does not read like ${name} at all, and I would rather ask than write something you did not mean.`
      : `${name} holds this: ${vowText || 'a vow they have not broken'}. Nothing in this scene forces it. ` +
        `Taken straight, this is not a choice they have access to.`;

  return {
    message,
    options: [
      { key: 'a', label: 'Rewrite it — I want a different approach', effect: 'revise' },
      {
        key: 'b',
        label: `Something has broken in ${name}. Establish what, and play the fallout.`,
        effect: 'establish-break',
      },
      { key: 'c', label: 'I meant a different character', effect: 'switch-character' },
      { key: 'd', label: 'Override — deliberate heel turn, play it straight', effect: 'override' },
    ],
  };
}

// ------------------------------------------------------------------- referee

const REFEREE_SYSTEM = `You adjudicate whether a player's action is possible in this world.

Lean permissive. Being loose about world facts costs nothing and buys
improvisation; being strict makes you worse company than a game master who
improvises freely.

Escalate only as far as needed:
- allow            harmless or interesting; canonise it
- allow-with-cost  it works, but the world charges for it
- reinterpret      nearly right; bend it to fit what is true
- friction         it fails for a reason the world supplies, in fiction
- contradiction    only for a hard contradiction with established state

If the player references something that does not exist but should, put it in
'spawn' and allow it. Never refuse flatly. Give each spawn a type: Character,
Location, Faction, Item, Concept or Event. Do not spawn what is already listed.

<knobs> holds the author's dials. canonFidelity decides how much weight the
source material carries: 'strict' treats it as settled, so an act that would
contradict it meets friction; 'flexible' lets small departures stand; 'au' means
this story has left canon behind and only what happened in it binds. danger
(0 to 1) sets how readily and how steeply the world charges a cost.

Reply with JSON only.`;

export async function referee(deps: RoleDeps, rawInput: string, jevAccepted = false): Promise<RefereeVerdict> {
  if (jevAccepted) return { ruling: 'allow', reasoning: '', cost: null, spawn: [] };
  const ctx = deps.ctx('referee', { rawInput });
  const frame = buildRefereeFrame(ctx, deps.data);
  deps.recordFrame('referee', frame);
  const raw = (await callJson(deps, 'referee', REFEREE_SYSTEM, frame.text, refereeSchema)) as Record<string, unknown>;

  const spawn = Array.isArray(raw.spawn)
    ? raw.spawn
        .map((s) => s as Record<string, unknown>)
        .filter((s) => typeof s.name === 'string' && s.name.length > 0)
        .map((s) => ({
          type: oneOf(s.type, ENTITY_TYPES, 'Concept'),
          name: String(s.name),
          summary: String(s.summary ?? ''),
        }))
    : [];

  return {
    ruling: oneOf<RefereeVerdict['ruling']>(
      raw.ruling,
      ['allow', 'allow-with-cost', 'reinterpret', 'friction', 'contradiction'],
      'allow',
    ),
    reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
    cost: typeof raw.cost === 'string' ? raw.cost : null,
    spawn,
  };
}

// ------------------------------------------------------------------ director

export const GM_MOVES = [
  'reveal an unwelcome truth',
  'offer an opportunity, with a cost',
  'put someone in a spot',
  'use up their resources',
  'turn their own move against them',
  'announce off-screen badness',
  'have an NPC act on their own agenda',
  'make the world push back physically',
  'advance or pay off an existing thread',
  'take a quiet beat',
] as const;

const DIRECTOR_SYSTEM = `You decide what happens next, choosing from a fixed menu of moves.

Available moves:
${GM_MOVES.map((m) => `- ${m}`).join('\n')}

Pick the move that best serves an existing thread that has an opening here. If
none has a meaningful opening, take a quiet beat or satisfy an active directive
without planting another lasting subplot.
Prefer advancing a thread toward an outcome, or paying it off when the story has
earned closure, over adding another unresolved question.

Keep no more than ${ACTIVE_THREAD_BUDGET} major threads active. Reuse a thread when
a new clue belongs to its existing question. At the budget, do not seed another
subplot; advance or close an existing thread, or choose a quiet beat. Never
force a resolution just to make room.

<knobs> holds the author's dials, from 0 to 1. danger: how much a move may
threaten or cost. pacing: low lingers, high pushes events forward. npcAgency: how
often others act on their own agendas. canonFidelity: 'strict' keeps developments
consistent with the source material, 'flexible' bends it, 'au' ignores it.

<pending-arrivals> lists reactions about to land. Those marked onscreen happen in
front of the player: work one into the beat when it fits. For
offscreen-discoverable, at most leave a trace they could notice. Never reveal or
hint at offscreen-hidden.

Honour active directives. A 'mandate' must be satisfied, but prefer to satisfy
it through characters pursuing their own agendas rather than an event dropping
from the sky.

A thread is resolved only when its central question or stakes have materially
changed; use a quiet beat when no thread has a meaningful next step.

Reply with JSON only.`;

export interface DirectorPlan {
  move: string;
  threadId: string | null;
  beat: string;
  reasoning: string;
}

export async function direct(deps: RoleDeps, rawInput: string): Promise<DirectorPlan> {
  const ctx = deps.ctx('director', { rawInput });
  const frame = buildDirectorFrame(ctx, deps.data);
  deps.recordFrame('director', frame);
  const raw = (await callJson(deps, 'director', DIRECTOR_SYSTEM, frame.text, directorSchema)) as Record<string, unknown>;
  return {
    move: typeof raw.move === 'string' ? raw.move : GM_MOVES[0],
    threadId: typeof raw.threadId === 'string' ? raw.threadId : null,
    beat: typeof raw.beat === 'string' ? raw.beat : 'continue',
    reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
  };
}

// ------------------------------------------------------------------ suggest

/** How many next-step options the player is offered. */
export const SUGGESTION_COUNT = 4;

const SUGGEST_SYSTEM = `You help the player of a role-play session decide what their
character might do next. You propose; you never decide, and nothing you write
enters the book.

Offer ${SUGGESTION_COUNT} distinct options the player character could plausibly try right
now, given where they are, who is with them, what they know, and what just
happened. Vary them: mix a bold move, a careful one, a social one, and one that
pursues an open thread. Keep each true to the character's sheet and vows.

Write each option as a short imperative in the player's shorthand, under fifteen
words, with no numbering and no explanation (for example: "ask the ferryman who
paid for the crossing"). Never invent world facts the scene has not established,
and never decide how an option turns out.

Reply with JSON only.`;

/**
 * Next-step options for the player character, on request. Runs on the
 * Director's provider: it is the role already reading the scene for openings,
 * and routing it there keeps a BYOK user's own key paying for it rather than
 * falling through to the server's default. Sampled warm, unlike the other
 * JSON roles, so asking again offers something new.
 */
export async function suggestOptions(deps: RoleDeps): Promise<string[]> {
  const ctx = deps.ctx('director');
  const frame = buildSuggestFrame(ctx, deps.data);
  deps.recordFrame('suggest', frame);
  const raw = (await callJson(deps, 'suggest', SUGGEST_SYSTEM, frame.text, suggestSchema, 1, 'director', 0.8)) as {
    options?: unknown;
  };
  const seen = new Set<string>();
  const options: string[] = [];
  for (const o of Array.isArray(raw.options) ? raw.options : []) {
    if (typeof o !== 'string') continue;
    const text = o.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim();
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    options.push(text.slice(0, 200));
    if (options.length === SUGGESTION_COUNT) break;
  }
  return options;
}

// ------------------------------------------------------------------ narrator

/**
 * Exported (unlike the other role prompt builders) so a caller that skips the
 * narrator role entirely — an MCP tool handing the frame to an external
 * model, see `src/mcp/` — can still show that model the exact system prompt
 * the in-process Narrator would have used. Keeping this identical between
 * the two paths is what makes the style contract mean the same thing whether
 * the prose comes from this engine's own provider or from whatever wrote it
 * on the other end of an MCP tool call.
 */
export function narratorSystem(style: StyleContract, verbatim: boolean): string {
  const wordRange = narrationWordRange(style.sceneTarget);
  return `You are the narrator of a role-play session. You write prose and nothing else.

You do not invent world facts. Render what the referee and director already
agreed on. If you need a detail they did not supply, keep it small and sensory
rather than consequential.

The player writes in shorthand. Turn it into finished prose in the established
voice. ${
    verbatim
      ? 'The player wrote polished prose this turn: preserve their sentences and build around them rather than paraphrasing.'
      : 'Their phrasing is a sketch, not a quote — you may render the gist freely.'
  }

Never invent a promise, a threat, or a revealed secret the player did not
specify. Inventing the gist of a line is fine; inventing a commitment is not.

Write plainly and specifically. Avoid stock somatic beats (breaths nobody knew
they were holding, clenching jaws, dropping stomachs), named emotions where a
shown one would do, and portentous one-line endings.

Do not write a heading, a preamble, or any commentary. Prose only.

Style contract:
pov: ${style.pov}
tense: ${style.tense}
register: ${style.register}
density: ${style.density}
genre: ${style.genreLens}
target: about ${style.sceneTarget} words (roughly ${wordRange.min}–${wordRange.max}; a soft range, not a hard cap).
Finish the current beat with a complete sentence, even if you go a little over; do not pad just to reach the target.`;
}

/**
 * Assembles exactly what the narrator role would send a provider, without
 * sending it. Exported for the MCP tool path (`src/mcp/tools.ts`), which
 * skips this engine's own Narrator role and hands an external model
 * (whatever wrote the request — Claude, ChatGPT, anything else speaking MCP)
 * the identical system prompt and scene frame instead, so the style contract
 * is honoured the same way regardless of which model ends up writing the
 * prose. `narrate()` below is now a thin wrapper: build the prompt, send it,
 * log the call — kept as one function for every caller that still wants the
 * engine to narrate for itself.
 */
export function buildNarratorPrompt(
  deps: RoleDeps,
  rawInput: string,
  agreedBeat: string,
  verbatim: boolean,
): { system: string; user: string; maxTokens: number } {
  const ctx = deps.ctx('narrate', { rawInput, agreedBeat });
  const frame = buildNarratorFrame(ctx, deps.data);
  deps.recordFrame('narrate', frame);
  const style = ctx.session.style;
  return {
    system: narratorSystem(style, verbatim),
    user: frame.text,
    maxTokens: narrationOutputTokenBudget(style.sceneTarget),
  };
}

export async function narrate(
  deps: RoleDeps,
  rawInput: string,
  agreedBeat: string,
  verbatim: boolean,
  onToken?: (chunk: string) => void,
): Promise<string> {
  const { system, user, maxTokens } = buildNarratorPrompt(deps, rawInput, agreedBeat, verbatim);
  const provider = deps.provider('narrate');
  let streamedText = '';
  const streamToken = onToken
    ? (chunk: string) => {
        streamedText += chunk;
        onToken(chunk);
      }
    : undefined;

  const req = adaptRequest(
    {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      role: 'narrate',
      maxTokens,
      temperature: 0.8,
      ...(streamToken ? { onToken: streamToken } : {}),
    },
    provider.capabilities,
  );
  const started = Date.now();
  let res: CompletionResult;
  try {
    res = await provider.complete(req);
  } catch (err) {
    deps.onProviderCall?.({
      role: 'narrate',
      provider: provider.id,
      attempt: 1,
      maxTokens: req.maxTokens,
      streaming: !!req.onToken,
      durationMs: Date.now() - started,
      ok: false,
      ...providerErrorFields(err, req),
    });
    throw err;
  }
  deps.onProviderCall?.({
    role: 'narrate',
    provider: provider.id,
    model: res.model,
    attempt: 1,
    maxTokens: req.maxTokens,
    streaming: !!req.onToken,
    tokensIn: res.tokensIn,
    tokensOut: res.tokensOut,
    responseChars: res.text.length,
    streamChars: streamedText.length,
    finishReason: res.finishReason,
    durationMs: Date.now() - started,
    ok: true,
  });
  let prose = streamedText.trim() || res.text.trim();

  // A broken or provider-specific streaming response can finish successfully
  // without yielding any text. Never let that empty result reach finishTurn:
  // the referee may already have written spawned metadata, making the story
  // look updated even though the turn has no prose. Retry once through the
  // provider's ordinary completion path, then fail loudly if it is still empty.
  if (!prose && onToken) {
    const { onToken: _stream, ...nonStreamingReq } = req;
    const retryReq = {
      ...nonStreamingReq,
      // Leave room for reasoning tokens before the provider emits visible prose.
      maxTokens: Math.max(1024, (nonStreamingReq.maxTokens ?? 512) * 2),
    };
    const retryStarted = Date.now();
    try {
      res = await provider.complete(retryReq);
    } catch (err) {
      deps.onProviderCall?.({
        role: 'narrate',
        provider: provider.id,
        attempt: 2,
        maxTokens: retryReq.maxTokens,
        streaming: false,
        durationMs: Date.now() - retryStarted,
        ok: false,
        ...providerErrorFields(err, retryReq),
      });
      throw err;
    }
    deps.onProviderCall?.({
      role: 'narrate',
      provider: provider.id,
      model: res.model,
      attempt: 2,
      maxTokens: retryReq.maxTokens,
      streaming: false,
      tokensIn: res.tokensIn,
      tokensOut: res.tokensOut,
      responseChars: res.text.length,
      streamChars: 0,
      finishReason: res.finishReason,
      durationMs: Date.now() - retryStarted,
      ok: true,
    });
    prose = res.text.trim();
    if (prose) onToken(prose);
  }

  deps.log('narrate', provider.id, res.model, res.tokensIn, res.tokensOut);
  if (!prose) {
    const error = new Error('narrator returned no prose; nothing was committed');
    Object.assign(error, { code: 'NARRATOR_EMPTY' });
    throw error;
  }
  return prose;
}

// ------------------------------------------------------------------- extract

const EXTRACT_SYSTEM = `You convert narrated prose into a structured state delta.

This is the contract that keeps the world consistent: anything the prose implies
but you omit did not happen. Record what changed, not what was described. Leave
a list empty when nothing in it changed.

Ids: use only entity ids listed in <known-ids>. To introduce something new, add
it to entityUpserts with a new id of the form type:kebab-name, using char, loc,
fac, item or concept as the type, and use that id everywhere else.

- events: one for anything consequential, with significance 0..1. Never list
  anyone marked [dead] as a participant, and name a body or a memory of them in
  the text instead.
- entityUpserts: new people, places, factions and things, or a lasting change to
  a known one. When someone dies, upsert them with status "dead"; otherwise
  status is null.
- conditionUpdates: patch holds locationId, mood, intent, injuries, inventory and
  presentWith. Use null for whatever did not change. injuries, inventory and
  presentWith replace the old list, so start from <conditions> and give the whole
  list.
- Moving: when the player character ends the passage somewhere other than
  <location>, set locationId in their patch to that place's id, and do the same
  for each person who went with them. A new place goes in entityUpserts first.
  presentWith is only for people with the player; use null unless someone joined
  or left.
- edgeAsserts: a lasting relation the prose established, as subject PREDICATE
  object. Prefer these predicates: ${SOCIAL_PREDICATES.join(', ')}.
- edgeRetires: a relation listed in <relations> that ended. Copy it exactly.
- relationshipUpdates: how fromId's feeling about toId shifted, each delta from
  -1 to 1 and usually under 0.2. Use 0 for no change.
- factsLearned is for information a character now holds. List exactly who knows
  it and who merely suspects. Do not add the player unless the prose shows them
  learning it.
- vowBreaks: only when the prose shows someone breaking a vow in <held-vows>.
- Set sceneAdvance true only if the prose clearly changes place or time.

Threads:
- Threads are scarce: use the matching existing thread id for a new clue or development; do not create a second thread for another facet of the same unresolved question.
- Open at most one new thread in a turn, with a null id and a title, and only for a distinct question with independent stakes and genuinely different possible outcomes.
- Keep at most ${ACTIVE_THREAD_BUDGET} major threads open. At capacity, do not open another; record the event or clue and advance an existing thread instead. Never invent a resolution just to free capacity.
- When the prose materially answers or drops an existing thread, update its listed id and set status to "resolved" or "abandoned". Lower tension when a thread loses urgency.

Reply with JSON only.`;

export async function extract(
  deps: RoleDeps,
  prose: string,
  rawInput: string,
  spawned: SpawnedEntity[] = [],
): Promise<{ delta: Delta; validation: ValidationResult }> {
  const ctx = deps.ctx('extract', { rawInput });
  const frame = buildExtractFrame(ctx, deps.data, prose, spawned);
  deps.recordFrame('extract', frame);
  const raw = await callJson(deps, 'extract', EXTRACT_SYSTEM, frame.text, deltaSchema, 2);

  const { delta, issues } = coerceDelta(raw);
  withSpawns(delta, spawned);
  const validation = await validateDelta(deps.world, delta);
  validation.issues = [...issues, ...validation.issues];
  validation.ok = validation.issues.filter((i) => !i.repaired).length === 0;
  return { delta, validation };
}

/** The agent-kept counterpart of `extract`: same validation, no model call. */
export async function agentDelta(
  world: World,
  raw: unknown,
  prose: string,
  spawned: SpawnedEntity[] = [],
): Promise<{ delta: Delta; validation: ValidationResult }> {
  const session = await world.session.get();
  const present = await resolvePresentIds(world, session);
  const known = present.length ? await world.graph.getMany(present) : new Map<string, never>();
  // validateDelta blocks any event naming the dead, so the fallback cast must not.
  const participants = present.filter((id) => known.get(id)?.props.status !== 'dead');
  const { delta, issues } = coerceAgentDelta(raw, prose, participants, session.currentLocationId);
  withSpawns(delta, spawned);
  const validation = await validateDelta(world, delta);
  validation.issues = [...issues, ...validation.issues];
  validation.ok = validation.issues.filter((i) => !i.repaired).length === 0;
  return { delta, validation };
}

/**
 * The Referee's spawns as upserts, leaving out anything the story already has
 * under that id or name. They join the delta rather than being written here, so
 * a turn that is blocked leaves nothing behind.
 */
export async function spawnUpserts(world: World, spawn: RefereeVerdict['spawn']): Promise<SpawnedEntity[]> {
  const out: SpawnedEntity[] = [];
  for (const s of spawn) {
    const id = spawnId(s.type, s.name);
    if (out.some((u) => u.id === id)) continue;
    if ((await world.graph.get(id)) || (await world.graph.resolveName(s.name))) continue;
    out.push({ id, type: s.type, name: s.name, summary: s.summary });
  }
  return out;
}

/** Puts the spawns the extractor did not record itself into the delta. */
function withSpawns(delta: Delta, spawned: SpawnedEntity[]): void {
  for (const s of spawned) {
    if (!delta.entityUpserts.some((u) => u.id === s.id)) delta.entityUpserts.push({ ...s, props: {} });
  }
}

export type { SessionState };
