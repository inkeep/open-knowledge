import { MAX_NEEDLES, pageNeedle, requiredRuns } from './grep-needles.ts';

const NARROWING_VALUE_SHORTS = new Set(['m', 'e', 'r', 'j', 'A', 'B', 'C']);
const NARROWING_VALUE_LONGS = new Set([
  'max-count',
  'color',
  'regexp',
  'replace',
  'context-separator',
  'threads',
]);
const NARROWING_SHORTS = new Set('isSFwxcloqnNHI0b'.split(''));
const NARROWING_LONGS = new Set([
  'ignore-case',
  'case-sensitive',
  'smart-case',
  'fixed-strings',
  'word-regexp',
  'line-regexp',
  'count',
  'count-matches',
  'files-with-matches',
  'only-matching',
  'quiet',
  'line-number',
  'no-line-number',
  'with-filename',
  'no-filename',
  'null',
  'byte-offset',
  'column',
  'no-column',
  'vimgrep',
  'heading',
]);
const CASE_OF_FLAG: Readonly<Record<string, CaseRule>> = {
  i: 'insensitive',
  'ignore-case': 'insensitive',
  s: 'sensitive',
  'case-sensitive': 'sensitive',
  S: 'smart',
  'smart-case': 'smart',
};

type CaseRule = 'sensitive' | 'insensitive' | 'smart';

interface NarrowableRg {
  readonly patterns: readonly string[];
  readonly fixed: boolean;
  readonly caseRule: CaseRule;
}

function narrowable(args: readonly string[]): NarrowableRg | undefined {
  const explicit: string[] = [];
  let positional: string | undefined;
  let fixed = false;
  let caseRule: CaseRule = 'smart';
  let endOfOptions = false;
  const flag = (name: string) => {
    caseRule = CASE_OF_FLAG[name] ?? caseRule;
    if (name === 'F' || name === 'fixed-strings') fixed = true;
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (endOfOptions || !arg.startsWith('-') || arg === '-') {
      if (positional === undefined && explicit.length === 0) positional = arg;
      continue;
    }
    if (arg.startsWith('--')) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (NARROWING_VALUE_LONGS.has(name)) {
        const value = inline ?? args[++index];
        if (value === undefined) return undefined;
        if (name === 'regexp') explicit.push(value);
        continue;
      }
      if (inline !== undefined || !NARROWING_LONGS.has(name)) return undefined;
      flag(name);
      continue;
    }
    for (let at = 1; at < arg.length; at++) {
      const short = arg[at] as string;
      if (NARROWING_VALUE_SHORTS.has(short)) {
        const value = arg.slice(at + 1) || args[++index];
        if (value === undefined) return undefined;
        if (short === 'e') explicit.push(value);
        break;
      }
      if (!NARROWING_SHORTS.has(short)) return undefined;
      flag(short);
    }
  }
  const patterns = positional === undefined ? explicit : [...explicit, positional];
  return { patterns, fixed, caseRule };
}

export function rgNeedles(args: readonly string[]): readonly string[] | undefined {
  const parsed = narrowable(args);
  if (parsed === undefined) return undefined;
  const { patterns, fixed, caseRule } = parsed;
  if (patterns.length === 0 || patterns.length > MAX_NEEDLES) return undefined;
  const ignoreCase =
    caseRule === 'insensitive' ||
    (caseRule === 'smart' && !patterns.some((pattern) => /[A-Z]/.test(pattern)));
  const needles: string[] = [];
  for (const pattern of patterns) {
    if (pattern.includes('\n')) return undefined;
    const runs = fixed ? [pattern] : requiredRuns(pattern, 'extended');
    const needle = runs === undefined ? undefined : pageNeedle(runs, ignoreCase);
    if (needle === undefined) return undefined;
    needles.push(needle);
  }
  return needles;
}
