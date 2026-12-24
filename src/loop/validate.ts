/**
 * JSON schemas for structured role output, plus the three-tier validator.
 * See DESIGN.md §4 (steps 7-8) and PLAN.md.
 *
 * Validation is tiered because the tiers deserve different responses:
 *   schema      — wrong shape. Retry with a repair prompt.
 *   referential — references entities that do not exist. Repair locally.
 *   semantic    — contradicts the graph. Surface it; never auto-commit.
 *
 * Silently discarding a delta is how the graph and the prose drift apart, so
 * the validator's job is to report precisely, not to quietly clean up.
 */
import type { Condition, Delta, EntityId, EntityType, Turn } from '../domain/types.ts';
import { emptyDelta } from '../domain/types.ts';
import type { JsonSchema } from '../providers/provider.ts';
import type { World } from '../store/index.ts';

// ------------------------------------------------------------------ schemas

export const ENTITY_TYPES = ['Character', 'Location', 'Faction', 'Item', 'Concept', 'Event'] as const satisfies readonly EntityType[];

export const intentSchema: JsonSchema = {
  name: 'intent',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['class', 'action', 'manner', 'targetNames', 'dialogueGist', 'verbatim'],
    properties: {
      class: { type: 'string', enum: ['action', 'dialogue', 'ooc-directive', 'meta-query'] },
      action: { type: 'string' },
      manner: { type: 'string' },
      targetNames: { type: 'array', items: { type: 'string' } },
      dialogueGist: { type: ['string', 'null'] },
      verbatim: { type: 'boolean' },
    },
  },
};

export const integritySchema: JsonSchema = {
  name: 'integrity',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['distance', 'violatedVowIds', 'reasoning'],
    properties: {
      distance: {
        type: 'string',
        enum: ['in-character', 'stretch', 'off-key', 'contract-breach', 'incoherent'],
      },
      violatedVowIds: { type: 'array', items: { type: 'string' } },
      reasoning: { type: 'string' },
    },
  },
};

export const refereeSchema: JsonSchema = {
  name: 'referee',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ruling', 'reasoning', 'cost', 'spawn'],
    properties: {
      ruling: {
        type: 'string',
        enum: ['allow', 'allow-with-cost', 'reinterpret', 'friction', 'contradiction'],
      },
      reasoning: { type: 'string' },
      cost: { type: ['string', 'null'] },
      spawn: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'name', 'summary'],
          properties: {
            type: { type: 'string', enum: [...ENTITY_TYPES] },
            name: { type: 'string' },
            summary: { type: 'string' },
          },
        },
      },
    },
  },
};

export const directorSchema: JsonSchema = {
  name: 'director',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['move', 'threadId', 'beat', 'reasoning'],
    properties: {
      move: { type: 'string' },
      threadId: { type: ['string', 'null'] },
      beat: { type: 'string' },
      reasoning: { type: 'string' },
    },
  },
};

/** Next-step options for the player: a short list of in-character moves, never a decision. */
export const suggestSchema: JsonSchema = {
  name: 'suggest',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['options'],
    properties: {
      options: { type: 'array', items: { type: 'string' } },
    },
  },
};

const STRINGS = { type: 'array', items: { type: 'string' } };

/** An object schema with every property required and nothing else allowed. */
function shape(properties: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

/**
 * Every item shape is spelled out: a bare `{ type: 'array' }` leaves the model
 * to guess field names, and `coerceDelta` drops whatever it guessed wrong.
 */
export const deltaSchema: JsonSchema = {
  name: 'delta',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['events', 'sceneAdvance'],
    properties: {
      events: {
        type: 'array',
        items: shape({
          text: { type: 'string' },
          participants: STRINGS,
          locationId: { type: ['string', 'null'] },
          significance: { type: 'number' },
        }),
      },
      entityUpserts: {
        type: 'array',
        items: shape({
          id: { type: 'string' },
          type: { type: 'string', enum: [...ENTITY_TYPES] },
          name: { type: 'string' },
          summary: { type: 'string' },
          status: { type: ['string', 'null'] },
        }),
      },
      edgeAsserts: {
        type: 'array',
        items: shape({
          subject: { type: 'string' },
          predicate: { type: 'string' },
          object: { type: 'string' },
          weight: { type: 'number' },
        }),
      },
      edgeRetires: {
        type: 'array',
        items: shape({ subject: { type: 'string' }, predicate: { type: 'string' }, object: { type: 'string' } }),
      },
      conditionUpdates: {
        type: 'array',
        items: shape({
          entityId: { type: 'string' },
          patch: shape({
            locationId: { type: ['string', 'null'] },
            mood: { type: ['string', 'null'] },
            intent: { type: ['string', 'null'] },
            injuries: { type: ['array', 'null'], items: { type: 'string' } },
            inventory: { type: ['array', 'null'], items: { type: 'string' } },
            presentWith: { type: ['array', 'null'], items: { type: 'string' } },
          }),
        }),
      },
      relationshipUpdates: {
        type: 'array',
        items: shape({
          fromId: { type: 'string' },
          toId: { type: 'string' },
          trustDelta: { type: 'number' },
          affectionDelta: { type: 'number' },
          respectDelta: { type: 'number' },
          note: { type: 'string' },
        }),
      },
      factsLearned: { type: 'array', items: shape({ text: { type: 'string' }, knownBy: STRINGS, suspectedBy: STRINGS }) },
      threadUpdates: {
        type: 'array',
        items: shape({
          id: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          stakes: { type: ['string', 'null'] },
          tensionDelta: { type: 'number' },
          parties: STRINGS,
          resolutions: STRINGS,
          status: { type: 'string', enum: ['open', 'resolved', 'abandoned'] },
        }),
      },
      vowBreaks: { type: 'array', items: shape({ entityId: { type: 'string' }, vowId: { type: 'string' } }) },
      sceneAdvance: { type: 'boolean' },
    },
  },
};

// ---------------------------------------------------------------- validation

export type ValidationTier = 'schema' | 'referential' | 'semantic';

export interface ValidationIssue {
  tier: ValidationTier;
  path: string;
  message: string;
  /** True when the validator repaired it rather than rejecting. */
  repaired: boolean;
}

export interface ValidationResult {
  ok: boolean;
  /** Repaired delta, safe to commit when `ok`. */
  delta: Delta;
  issues: ValidationIssue[];
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0.5): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asObject(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Strings from a list, or from a lone string where a list belonged. */
function asStrings(v: unknown): string[] {
  const list = typeof v === 'string' ? [v] : asArray(v);
  return list.map((x) => asString(x).trim()).filter(Boolean);
}

/** `v` when it is one of `allowed` (ignoring case), else `fallback`. Models paraphrase enums they were not constrained to. */
export function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  const s = asString(v).trim().toLowerCase();
  return allowed.find((a) => a.toLowerCase() === s) ?? fallback;
}

const TYPE_BY_PREFIX: Record<string, EntityType> = {
  char: 'Character',
  character: 'Character',
  loc: 'Location',
  location: 'Location',
  fac: 'Faction',
  faction: 'Faction',
  item: 'Item',
  concept: 'Concept',
  ev: 'Event',
  event: 'Event',
};

/**
 * The part of a condition patch the sheet can hold. The patch is written onto
 * the sheet as is, and the sheet is rendered into every later frame, so one
 * `injuries: "cut hand"` would otherwise fail every turn after it. Null means
 * "unchanged", which is what the schema has models send for it.
 */
export function cleanConditionPatch(raw: unknown): Partial<Condition> {
  const o = asObject(raw);
  const patch: Partial<Condition> = {};
  if (typeof o.locationId === 'string' && o.locationId) patch.locationId = o.locationId;
  for (const key of ['mood', 'intent'] as const) {
    const v = o[key];
    if (typeof v === 'string') patch[key] = v;
  }
  for (const key of ['injuries', 'inventory', 'presentWith'] as const) {
    if (typeof o[key] === 'string' || Array.isArray(o[key])) patch[key] = asStrings(o[key]);
  }
  return patch;
}

/**
 * Tier 1: coerce raw model output into a Delta. Tolerant on purpose — a missing
 * optional array is not worth a retry, but a missing `events` array is, because
 * a turn that narrates something and records no event is exactly the drift the
 * delta contract exists to prevent.
 */
export function coerceDelta(raw: unknown): { delta: Delta; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const delta = emptyDelta();

  if (typeof raw !== 'object' || raw === null) {
    issues.push({ tier: 'schema', path: '', message: 'response was not an object', repaired: false });
    return { delta, issues };
  }
  const o = raw as Record<string, unknown>;

  const events = asArray(o.events);
  if (events.length === 0) {
    issues.push({ tier: 'schema', path: 'events', message: 'no events recorded for a narrated turn', repaired: false });
  }
  for (const [i, e] of events.entries()) {
    if (typeof e !== 'object' || e === null) {
      issues.push({ tier: 'schema', path: `events[${i}]`, message: 'not an object', repaired: true });
      continue;
    }
    const ev = e as Record<string, unknown>;
    const text = asString(ev.text);
    if (!text) {
      issues.push({ tier: 'schema', path: `events[${i}].text`, message: 'missing text', repaired: true });
      continue;
    }
    delta.events.push({
      text,
      participants: asArray(ev.participants).map((p) => asString(p)).filter(Boolean),
      locationId: typeof ev.locationId === 'string' ? ev.locationId : null,
      significance: Math.max(0, Math.min(1, asNumber(ev.significance))),
    });
  }

  for (const u of asArray(o.entityUpserts)) {
    const e = asObject(u);
    const id = asString(e.id);
    const name = asString(e.name);
    if (!id || !name) {
      issues.push({ tier: 'schema', path: 'entityUpserts', message: 'upsert missing id or name', repaired: true });
      continue;
    }
    const props = { ...asObject(e.props) };
    if (typeof e.status === 'string' && e.status) props.status = e.status;
    // Compared by exact value wherever the dead are filtered out.
    if (typeof props.status === 'string' && /^(dead|deceased|killed)$/i.test(props.status.trim())) props.status = 'dead';
    delta.entityUpserts.push({
      id,
      type: oneOf(e.type, ENTITY_TYPES, TYPE_BY_PREFIX[id.split(':')[0]!.toLowerCase()] ?? 'Concept'),
      name,
      summary: asString(e.summary),
      props,
    });
  }

  for (const a of asArray(o.edgeAsserts)) {
    const e = asObject(a);
    const subject = asString(e.subject);
    const predicate = asString(e.predicate);
    const object = asString(e.object);
    if (!subject || !predicate || !object) {
      issues.push({ tier: 'schema', path: 'edgeAsserts', message: 'incomplete edge', repaired: true });
      continue;
    }
    delta.edgeAsserts.push({ subject, predicate, object, weight: asNumber(e.weight) });
  }

  for (const r of asArray(o.edgeRetires)) {
    const e = asObject(r);
    const subject = asString(e.subject);
    const predicate = asString(e.predicate);
    const object = asString(e.object);
    if (subject && predicate && object) delta.edgeRetires.push({ subject, predicate, object });
  }

  for (const c of asArray(o.conditionUpdates)) {
    const e = asObject(c);
    const entityId = asString(e.entityId);
    const patch = cleanConditionPatch(e.patch);
    if (!entityId || Object.keys(patch).length === 0) continue;
    delta.conditionUpdates.push({ entityId, patch });
  }

  for (const r of asArray(o.relationshipUpdates)) {
    const e = asObject(r);
    const fromId = asString(e.fromId);
    const toId = asString(e.toId);
    if (!fromId || !toId) continue;
    delta.relationshipUpdates.push({
      fromId,
      toId,
      trustDelta: asNumber(e.trustDelta, 0),
      affectionDelta: asNumber(e.affectionDelta, 0),
      respectDelta: asNumber(e.respectDelta, 0),
      note: asString(e.note),
    });
  }

  for (const f of asArray(o.factsLearned)) {
    const e = asObject(f);
    const text = asString(e.text);
    if (!text) continue;
    delta.factsLearned.push({
      text,
      knownBy: asArray(e.knownBy).map((x) => asString(x)).filter(Boolean),
      suspectedBy: asArray(e.suspectedBy).map((x) => asString(x)).filter(Boolean),
    });
  }

  for (const t of asArray(o.threadUpdates)) {
    const e = asObject(t);
    delta.threadUpdates.push({
      id: e.id ? asString(e.id) : undefined,
      title: e.title ? asString(e.title) : undefined,
      stakes: e.stakes ? asString(e.stakes) : undefined,
      tensionDelta: e.tensionDelta !== undefined ? asNumber(e.tensionDelta, 0) : undefined,
      // An empty list is the schema's "unchanged", not a request to clear the thread.
      parties: asStrings(e.parties).length ? asStrings(e.parties) : undefined,
      resolutions: asStrings(e.resolutions).length ? asStrings(e.resolutions) : undefined,
      status: e.status ? oneOf(e.status, ['open', 'resolved', 'abandoned'] as const, 'open') : undefined,
    });
  }

  for (const v of asArray(o.vowBreaks)) {
    const e = asObject(v);
    const entityId = asString(e.entityId);
    const vowId = asString(e.vowId);
    if (entityId && vowId) delta.vowBreaks.push({ entityId, vowId });
  }

  delta.sceneAdvance = o.sceneAdvance === true;
  return { delta, issues };
}

/**
 * The agent's `world` argument as a delta. With no usable event, the turn gets
 * one from the prose, since an agent-kept turn must not block on bookkeeping.
 */
export function coerceAgentDelta(
  raw: unknown,
  prose: string,
  participants: EntityId[],
  locationId: EntityId | null,
): { delta: Delta; issues: ValidationIssue[] } {
  const o = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const usable = asArray(o.events).some(
    (e) => typeof e === 'object' && e !== null && asString((e as Record<string, unknown>).text).trim() !== '',
  );
  const events = usable
    ? o.events
    : [{ text: prose.replace(/\s+/g, ' ').trim().slice(0, 160), participants, locationId, significance: 0.5 }];
  return coerceDelta({ ...o, events });
}

/**
 * Tiers 2 and 3. Unknown entity references are repaired by name resolution when
 * possible and dropped when not, because a dangling edge is worse than a missing
 * one — it makes the Referee confidently wrong later.
 */
export function validateDelta(world: World, delta: Delta): ValidationResult {
  const issues: ValidationIssue[] = [];

  // Entities this delta introduces are legitimate references within it, but
  // validation must not persist them: a delta can still be rejected below, and
  // writing here — outside the commit transaction — would leave orphaned
  // `emergent:` entities in the graph with no corresponding accepted delta.
  const introducedIds = new Set(delta.entityUpserts.map((u) => u.id));

  const resolve = (id: EntityId, path: string): EntityId | null => {
    if (!id) return null;
    if (world.graph.has(id) || introducedIds.has(id)) return id;
    const byName = world.graph.resolveName(id);
    if (byName) {
      issues.push({ tier: 'referential', path, message: `resolved "${id}" to ${byName.id}`, repaired: true });
      return byName.id;
    }
    issues.push({ tier: 'referential', path, message: `unknown entity "${id}"`, repaired: true });
    return null;
  };

  const typeOf = (id: EntityId): EntityType | undefined =>
    world.graph.get(id)?.type ?? delta.entityUpserts.find((u) => u.id === id)?.type;

  for (const ev of delta.events) {
    ev.participants = ev.participants.map((p) => resolve(p, 'events.participants')).filter((p): p is string => !!p);
    if (ev.locationId) ev.locationId = resolve(ev.locationId, 'events.locationId');
  }

  delta.edgeAsserts = delta.edgeAsserts.filter((a) => {
    const s = resolve(a.subject, 'edgeAsserts.subject');
    const o = resolve(a.object, 'edgeAsserts.object');
    if (!s || !o) return false;
    a.subject = s;
    a.object = o;
    return true;
  });

  delta.edgeRetires = delta.edgeRetires.filter((r) => {
    const s = resolve(r.subject, 'edgeRetires.subject');
    const o = resolve(r.object, 'edgeRetires.object');
    if (!s || !o) return false;
    r.subject = s;
    r.object = o;
    // Retiring an edge that was never asserted is a semantic contradiction: the
    // model believes a relation existed that the graph never had.
    const live = world.graph.edgesFrom(s).some((e) => e.predicate === r.predicate && e.object === o);
    if (!live) {
      issues.push({
        tier: 'semantic',
        path: 'edgeRetires',
        message: `no live edge ${s} -[${r.predicate}]-> ${o} to retire`,
        repaired: true,
      });
      return false;
    }
    return true;
  });

  delta.conditionUpdates = delta.conditionUpdates.filter((c) => {
    const id = resolve(c.entityId, 'conditionUpdates.entityId');
    if (!id) return false;
    c.entityId = id;
    if (c.patch.locationId) {
      const place = resolve(c.patch.locationId, 'conditionUpdates.patch.locationId');
      if (place && typeOf(place) === 'Location') {
        c.patch.locationId = place;
      } else {
        if (place) {
          issues.push({
            tier: 'semantic',
            path: 'conditionUpdates.patch.locationId',
            message: `${place} is not a Location`,
            repaired: true,
          });
        }
        delete c.patch.locationId;
      }
    }
    if (c.patch.presentWith) {
      c.patch.presentWith = c.patch.presentWith
        .map((p) => resolve(p, 'conditionUpdates.patch.presentWith'))
        .filter((p): p is string => !!p && p !== id);
    }
    return Object.keys(c.patch).length > 0;
  });

  delta.relationshipUpdates = delta.relationshipUpdates.filter((r) => {
    const f = resolve(r.fromId, 'relationshipUpdates.fromId');
    const t = resolve(r.toId, 'relationshipUpdates.toId');
    if (!f || !t) return false;
    r.fromId = f;
    r.toId = t;
    return true;
  });

  for (const f of delta.factsLearned) {
    f.knownBy = f.knownBy.map((k) => resolve(k, 'factsLearned.knownBy')).filter((k): k is string => !!k);
    f.suspectedBy = f.suspectedBy.map((k) => resolve(k, 'factsLearned.suspectedBy')).filter((k): k is string => !!k);
  }

  // Semantic: a vow break must name a vow the character actually holds.
  delta.vowBreaks = delta.vowBreaks.filter((v) => {
    const sheet = world.cast.get(v.entityId);
    if (!sheet) {
      issues.push({ tier: 'semantic', path: 'vowBreaks', message: `no sheet for ${v.entityId}`, repaired: true });
      return false;
    }
    if (!sheet.contract.vows.some((vow) => vow.id === v.vowId)) {
      issues.push({
        tier: 'semantic',
        path: 'vowBreaks',
        message: `${v.entityId} holds no vow "${v.vowId}"`,
        repaired: true,
      });
      return false;
    }
    return true;
  });

  // Semantic: acting on an entity the chronicle says is gone.
  for (const ev of delta.events) {
    for (const p of ev.participants) {
      const e = world.graph.get(p);
      if (e && e.props.status === 'dead') {
        issues.push({
          tier: 'semantic',
          path: 'events.participants',
          message: `${p} is recorded dead but participates in an event`,
          repaired: false,
        });
      }
    }
  }

  const blocking = issues.filter((i) => !i.repaired);
  return { ok: blocking.length === 0, delta, issues };
}

/** The tension the director's steer adds to the thread a turn was steered toward. */
export const STEER_BUMP = 0.05;

/**
 * A turn recorded before meta.threadId existed: its steered thread is the one whose tension rose by the
 * bump beyond the turn's own tensionDelta, between the base checkpoint (`before`) and the turn's (`after`).
 */
export function legacySteeredThread(old: Turn, after: Array<Record<string, unknown>>, before: Map<string, number>): string | null {
  const own = new Map<string, number>();
  for (const t of old.delta?.threadUpdates ?? []) if (t.id) own.set(t.id, (own.get(t.id) ?? 0) + (t.tensionDelta ?? 0));
  for (const row of after) {
    const id = String(row.id);
    const base = before.get(id);
    if (base !== undefined && Math.abs(Number(row.tension) - base - (own.get(id) ?? 0) - STEER_BUMP) < 1e-6) return id;
  }
  return null;
}

/** Vow breaks the integrity check flagged were authorised by the player, not the agent's world, so a re-commit keeps them. */
export function carryAuthorisedVowBreaks(old: Turn, delta: Delta): void {
  const flagged = old.meta.integrity?.violatedVows ?? [];
  for (const v of old.delta?.vowBreaks ?? []) {
    if (flagged.includes(v.vowId) && !delta.vowBreaks.some((b) => b.vowId === v.vowId)) delta.vowBreaks.push(v);
  }
}
