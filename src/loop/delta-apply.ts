/**
 * The parts of applying a delta that are decisions rather than writes, shared by
 * both engines so they cannot drift.
 */
import type { Delta, Entity, EntityId, EntityType, SessionState } from '../domain/types.ts';

type Upsert = Delta['entityUpserts'][number];

/**
 * What to store for an upsert. A delta only says what changed ("she is dead
 * now"), so an entity the story already has keeps everything it did not mention:
 * its summary, its other props, and where it came from.
 */
export function mergeUpsert(
  existing: Entity | undefined,
  u: Upsert,
  scene: number,
): Partial<Entity> & Pick<Entity, 'id' | 'type' | 'name'> {
  if (!existing) return { ...u, provenance: `emergent:${scene}`, createdScene: scene, salience: 0.6 };
  return {
    id: u.id,
    type: existing.type,
    name: u.name,
    summary: u.summary || existing.summary,
    props: { ...existing.props, ...u.props },
    provenance: existing.provenance,
    confidence: existing.confidence,
    depthLevel: existing.depthLevel,
    createdScene: existing.createdScene,
    salience: Math.max(existing.salience, 0.6),
  };
}

/** Where this delta takes the player, or null when they stay put. */
export function playerDestination(delta: Delta, session: SessionState): EntityId | null {
  const moves = delta.conditionUpdates.filter((c) => c.entityId === session.playerCharacterId && c.patch.locationId);
  const to = moves.at(-1)?.patch.locationId ?? null;
  return to === session.currentLocationId ? null : to;
}

/**
 * The condition updates to write. A player who moves leaves behind whoever was
 * with them, unless the delta says who is there now: anyone who came along is
 * moved to the new place by their own update, which puts them on stage.
 */
export function conditionWrites(delta: Delta, session: SessionState): Delta['conditionUpdates'] {
  if (!playerDestination(delta, session)) return delta.conditionUpdates;
  const player = session.playerCharacterId;
  if (delta.conditionUpdates.some((c) => c.entityId === player && c.patch.presentWith)) return delta.conditionUpdates;
  return [...delta.conditionUpdates, { entityId: player, patch: { presentWith: [] } }];
}

const ID_PREFIX: Record<EntityType, string> = {
  Character: 'char',
  Location: 'loc',
  Faction: 'fac',
  Item: 'item',
  Event: 'event',
  Concept: 'concept',
};

/** The id for something the Referee allowed into being. Letters of any script count, or every such name would share one id. */
export function spawnId(type: EntityType, name: string): EntityId {
  const slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return `${ID_PREFIX[type]}:${slug}`;
}
