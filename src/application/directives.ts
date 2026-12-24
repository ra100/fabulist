import type { Directive } from '../domain/types.ts';
import { MAX_DIRECTIVE_CHARS } from '../server/contracts.ts';

export interface DirectiveDraft {
  text: string;
  scope?: Directive['scope'];
  strength?: Directive['strength'];
  lifetimeScenes?: number | null;
}

export interface DirectiveRecalculation {
  raisedThreads: string[];
  loweredThreads: string[];
  [key: string]: unknown;
}

export interface DirectiveRepository {
  currentScene(): number | Promise<number>;
  create(directive: Omit<Directive, 'id'>): Directive | Promise<Directive>;
  recalculate(id: string, text: string): DirectiveRecalculation | Promise<DirectiveRecalculation>;
  threadTitles(ids: string[]): Map<string, string> | Promise<Map<string, string>>;
}

export async function createDirective(repository: DirectiveRepository, draft: DirectiveDraft) {
  const created = await repository.create({
    text: draft.text,
    scope: draft.scope ?? 'chapter',
    strength: draft.strength ?? 'push',
    // An explicit null means it never expires.
    lifetimeScenes: draft.lifetimeScenes === undefined ? 5 : draft.lifetimeScenes,
    status: 'active',
    createdScene: await repository.currentScene(),
  });
  const diff = await repository.recalculate(created.id, created.text);
  const titles = await repository.threadTitles([...diff.raisedThreads, ...diff.loweredThreads]);
  return {
    directive: created,
    diff: {
      ...diff,
      raisedThreadTitles: diff.raisedThreads.map((id) => titles.get(id) ?? id),
      loweredThreadTitles: diff.loweredThreads.map((id) => titles.get(id) ?? id),
    },
  };
}

/** The instruction inside out-of-character input, without the marker that introduced it. */
export function directiveText(rawInput: string): string {
  return rawInput
    .trim()
    .replace(/^(?:\[|\()?\s*(?:ooc\b|note:|\/\/)[\s:,-]*/i, '')
    .trim()
    .slice(0, MAX_DIRECTIVE_CHARS);
}

/** What to tell the player once their out-of-character instruction is a directive. */
export function directiveNote(
  directive: Directive,
  diff: { raisedThreadTitles: string[]; loweredThreadTitles: string[] },
): string {
  const parts = [`Noted as a direction for the story, not something your character does: "${directive.text}"`];
  if (directive.lifetimeScenes !== null) parts.push(`It steers the next ${directive.lifetimeScenes} scenes.`);
  if (diff.raisedThreadTitles.length) parts.push(`Threads it brings forward: ${diff.raisedThreadTitles.join('; ')}.`);
  if (diff.loweredThreadTitles.length) parts.push(`Threads it eases off: ${diff.loweredThreadTitles.join('; ')}.`);
  return parts.join(' ');
}
