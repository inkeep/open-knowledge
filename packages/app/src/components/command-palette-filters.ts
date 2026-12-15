import { MENTION_TRIGGER_CHARS } from '@/editor/mentions/mention-trigger-chars';
import type { BrainSearchEntry } from './command-palette-search.ts';

export const BRAIN_QUERY_PREFIX = 'in:';
export const TAG_QUERY_PREFIX = 'tag:';
export const COMMENT_QUERY_PREFIX = 'comment:';

export const PALETTE_BRAINS_SEARCH_CONCURRENCY = 4;
export const PALETTE_BRAINS_SEARCH_PER_BRAIN = 8;
export const PALETTE_BRAINS_SEARCH_MAX_ROWS = 40;
export const PALETTE_BRAINS_SEARCH_DEBOUNCE_MS = 250;

export type PaletteBrainScope =
  | { readonly kind: 'brain'; readonly key: string; readonly name: string }
  | { readonly kind: 'all' }
  | { readonly kind: 'picking' };

export interface PaletteQueryBadge {
  readonly kind: 'tag' | 'mention' | 'comment';
  readonly value: string | null;
}

export interface PaletteQueryParts {
  readonly badge: PaletteQueryBadge | null;
  readonly prefix: string;
  readonly text: string;
}

export function pickedValueFilter(rest: string, picked: string | null): string | null {
  if (picked === null || picked === '') return null;
  const typed = rest.trimStart();
  if (typed === picked) return '';
  return typed.startsWith(`${picked} `) ? typed.slice(picked.length + 1) : null;
}

function partsAfter(
  kind: 'tag' | 'mention',
  lead: string,
  rest: string,
  picked: string | null,
): PaletteQueryParts {
  const filter = pickedValueFilter(rest, picked);
  if (filter === null || picked === null)
    return { badge: { kind, value: null }, prefix: lead, text: rest };
  return { badge: { kind, value: picked }, prefix: `${lead}${picked} `, text: filter };
}

export function splitPaletteQuery(
  query: string,
  options: {
    readonly filters: boolean;
    readonly mentions: boolean;
    readonly comments: boolean;
    readonly pickedTag: string | null;
    readonly pickedMention: string | null;
  },
): PaletteQueryParts {
  if (options.comments && query.toLowerCase().startsWith(COMMENT_QUERY_PREFIX)) {
    return {
      badge: { kind: 'comment', value: null },
      prefix: query.slice(0, COMMENT_QUERY_PREFIX.length),
      text: query.slice(COMMENT_QUERY_PREFIX.length),
    };
  }
  if (!options.filters) return { badge: null, prefix: '', text: query };
  if (query.toLowerCase().startsWith(TAG_QUERY_PREFIX)) {
    return partsAfter(
      'tag',
      query.slice(0, TAG_QUERY_PREFIX.length),
      query.slice(TAG_QUERY_PREFIX.length),
      options.pickedTag,
    );
  }
  const trigger = options.mentions
    ? MENTION_TRIGGER_CHARS.find((char) => query.startsWith(char))
    : undefined;
  if (trigger !== undefined) {
    return partsAfter('mention', trigger, query.slice(trigger.length), options.pickedMention);
  }
  return { badge: null, prefix: '', text: query };
}

export function brainsInScope<Brain extends { readonly key: string }>(
  scope: PaletteBrainScope,
  brains: readonly Brain[],
): readonly Brain[] | null {
  if (scope.kind === 'picking') return null;
  if (scope.kind === 'all') return brains;
  return brains.filter((brain) => brain.key === scope.key);
}

export function settingsInBrainScope<Entry extends { readonly brainKey?: string }>(
  entries: readonly Entry[],
  scope: PaletteBrainScope,
): readonly Entry[] {
  if (scope.kind !== 'brain') return entries;
  return entries.filter((entry) => entry.brainKey === undefined || entry.brainKey === scope.key);
}

const SEARCH_INPUT_SEPARATOR = '\u0000';

export function encodeBrainsSearchInput(scope: PaletteBrainScope, text: string): string {
  const scopeId = scope.kind === 'brain' ? `brain:${scope.key}` : scope.kind;
  return `${scopeId}${SEARCH_INPUT_SEPARATOR}${text}`;
}

export function settledBrainsSearchText(settled: string, current: string): string {
  const scopeEnd = current.indexOf(SEARCH_INPUT_SEPARATOR) + 1;
  return settled.startsWith(current.slice(0, scopeEnd)) ? settled.slice(scopeEnd) : '';
}

export function typedTagPick(query: string, knownTagNames: ReadonlySet<string>): string | null {
  if (!query.toLowerCase().startsWith(TAG_QUERY_PREFIX)) return null;
  const typed = query.slice(TAG_QUERY_PREFIX.length).trimStart();
  const nameEnd = typed.indexOf(' ');
  if (nameEnd <= 0) return null;
  const name = typed.slice(0, nameEnd);
  return knownTagNames.has(name) ? name : null;
}

export function parseCommentPaletteQuery(query: string): string | null {
  return query.toLowerCase().startsWith(COMMENT_QUERY_PREFIX)
    ? query.slice(COMMENT_QUERY_PREFIX.length).trim()
    : null;
}

export function brainPickQuery(text: string): string | null {
  return text.toLowerCase().startsWith(BRAIN_QUERY_PREFIX)
    ? text.slice(BRAIN_QUERY_PREFIX.length).trimStart()
    : null;
}

export interface PaletteSearchBrain {
  readonly key: string;
  readonly name: string;
}

export interface PaletteBrainResult {
  readonly brain: PaletteSearchBrain;
  readonly entry: BrainSearchEntry;
}

export function brainResultKey({ brain, entry }: PaletteBrainResult): string {
  const target =
    entry.kind === 'folder' ? 'folder' : entry.bodyIndexed === false ? 'stored-file' : 'page';
  return `${brain.key}:${target}:${entry.path}`;
}

export function mergeBrainResults(
  brains: readonly PaletteSearchBrain[],
  answers: ReadonlyMap<string, readonly BrainSearchEntry[]>,
  shownKeys: ReadonlySet<string> = new Set(),
  maxRows: number = PALETTE_BRAINS_SEARCH_MAX_ROWS,
): PaletteBrainResult[] {
  const ranked: PaletteBrainResult[] = [];
  const deepest = Math.max(0, ...brains.map((brain) => answers.get(brain.key)?.length ?? 0));
  for (let rank = 0; rank < deepest; rank += 1) {
    for (const brain of brains) {
      const entry = answers.get(brain.key)?.[rank];
      if (entry !== undefined) ranked.push({ brain, entry });
    }
  }
  let room = maxRows - ranked.filter((row) => shownKeys.has(brainResultKey(row))).length;
  return ranked.filter((row) => {
    if (shownKeys.has(brainResultKey(row))) return true;
    room -= 1;
    return room >= 0;
  });
}

export function mergeBrainTags<Tag extends { name: string; count: number; isLeaf: boolean }>(
  lists: readonly (readonly Tag[])[],
): { name: string; count: number; isLeaf: boolean }[] {
  const merged = new Map<string, { name: string; count: number; isLeaf: boolean }>();
  for (const tag of lists.flat()) {
    const known = merged.get(tag.name);
    merged.set(tag.name, {
      name: tag.name,
      count: (known?.count ?? 0) + tag.count,
      isLeaf: (known?.isLeaf ?? true) && tag.isLeaf,
    });
  }
  return [...merged.values()];
}

export function mergeBrainPeople<Person extends { readonly userId: string }>(
  lists: readonly (readonly Person[])[],
): Person[] {
  const merged = new Map<string, Person>();
  for (const person of lists.flat())
    if (!merged.has(person.userId)) merged.set(person.userId, person);
  return [...merged.values()];
}

export type ConcurrencyLimiter = <T>(signal: AbortSignal, run: () => Promise<T>) => Promise<T>;

export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  };
  return async (signal, run) => {
    if (running < limit) {
      running += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', cancel, { once: true });
        waiting.push(start);
      });
    }
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      release();
    }
  };
}
