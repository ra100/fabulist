/**
 * The Extractor's slots, shared by both engines' frame builders.
 *
 * The Extractor may only name ids it was shown, so this frame has to hold every
 * id the prose is likely to need: where the player could have gone, who they
 * could have met, which relations could have ended and which vows could have
 * broken. An id missing here is a change that gets dropped or duplicated.
 */
import type { CharacterSheet, Edge, Entity, EntityId, Thread } from '../domain/types.ts';
import { Priority, type SlotSpec } from './budget.ts';

export interface ExtractFrameInput {
  actorId: EntityId;
  locationId: EntityId | null;
  present: Array<{ id: EntityId; entity: Entity | undefined; sheet: CharacterSheet | undefined }>;
  /** Everything else worth naming, most relevant first. Duplicates and present cast are skipped. */
  nearby: Array<Pick<Entity, 'id' | 'name' | 'type'> & { props?: Record<string, unknown> }>;
  /** Live edges around the scene. */
  edges: Edge[];
  threads: Thread[];
  prose: string;
  rawInput: string;
}

const NEARBY_MAX = 60;

export function extractSlots(input: ExtractFrameInput): SlotSpec[] {
  const presentIds = new Set(input.present.map((p) => p.id));
  const dead = (props: Record<string, unknown> | undefined) => (props?.status === 'dead' ? ' [dead]' : '');

  const lines = input.present.map(({ id, entity }) =>
    entity ? `${id} = ${entity.name} (${entity.type}) [present]${dead(entity.props)}` : `${id} [present]`,
  );
  const listed = new Set<EntityId>(presentIds);
  for (const e of input.nearby) {
    if (listed.size >= presentIds.size + NEARBY_MAX) break;
    if (listed.has(e.id)) continue;
    listed.add(e.id);
    lines.push(`${e.id} = ${e.name} (${e.type})${dead(e.props)}`);
  }

  const conditions: string[] = [];
  const vows: string[] = [];
  for (const { id, sheet } of input.present) {
    if (!sheet) continue;
    const c = sheet.condition;
    const parts = [
      c.mood && `mood: ${c.mood}`,
      c.injuries.length && `injuries: ${c.injuries.join(', ')}`,
      c.inventory.length && `inventory: ${c.inventory.join(', ')}`,
      c.presentWith.length && `presentWith: ${c.presentWith.join(', ')}`,
    ].filter(Boolean);
    if (parts.length) conditions.push(`${id} ${parts.join(' | ')}`);
    for (const v of sheet.contract.vows) if (!v.broken) vows.push(`entityId=${id} vowId=${v.id} ${v.text}`);
  }

  const relations = [
    ...new Set(
      input.edges
        .filter((e) => listed.has(e.subject) && listed.has(e.object))
        .map((e) => `${e.subject} ${e.predicate} ${e.object}`),
    ),
  ];

  return [
    { name: 'actor', priority: Priority.agreedBeat, content: input.actorId, evictable: false },
    { name: 'location', priority: Priority.locationCard, content: input.locationId ?? '', evictable: false },
    { name: 'known-ids', priority: Priority.presentCast, content: lines.join('\n'), evictable: false, maxTokens: 1600 },
    { name: 'conditions', priority: Priority.playerSheet, content: conditions.join('\n'), maxTokens: 500 },
    { name: 'held-vows', priority: Priority.playerSheet, content: vows.join('\n'), maxTokens: 400 },
    { name: 'relations', priority: Priority.neighbourhood, content: relations.join('\n'), maxTokens: 700 },
    {
      name: 'threads',
      priority: Priority.openThreads,
      content: input.threads.map((t) => `id=${t.id} ${t.title}`).join('\n'),
      maxTokens: 400,
    },
    { name: 'prose', priority: Priority.agreedBeat, content: input.prose, evictable: false },
    { name: 'player-input', priority: Priority.recentProse, content: input.rawInput, maxTokens: 300 },
  ];
}
