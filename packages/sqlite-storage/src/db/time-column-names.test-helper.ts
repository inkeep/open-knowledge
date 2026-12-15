const NAME_WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g;

const TIME_WORDS: ReadonlySet<string> = new Set([
  'at',
  'time',
  'date',
  'datetime',
  'timestamp',
  'ts',
  'expires',
  'expiry',
  'deadline',
]);

const BOUND_WORDS: ReadonlySet<string> = new Set([
  'since',
  'until',
  'after',
  'before',
  'start',
  'end',
]);

const CHANGE_WORDS: ReadonlySet<string> = new Set([
  'created',
  'modified',
  'updated',
  'deleted',
  'published',
  'edited',
  'expired',
  'revoked',
]);

const UNIT_WORDS: ReadonlySet<string> = new Set(['ms', 'millis', 'seconds', 'secs']);

export type TimeColumnName = 'time' | 'change' | 'other';

export function timeColumnName(name: string): TimeColumnName {
  const words = (name.match(NAME_WORD) ?? []).map((word) => word.toLowerCase());
  const withUnit = UNIT_WORDS.has(words.at(-1) ?? '');
  const index = words.length - (withUnit ? 2 : 1);
  const word = words[index] ?? '';
  if (TIME_WORDS.has(word) || (index > 0 && BOUND_WORDS.has(word))) return 'time';
  if (CHANGE_WORDS.has(word)) return withUnit ? 'time' : 'change';
  return 'other';
}
