import { grepValueFlags } from './parse-command.ts';

const SHORT_WITHOUT_VALUE = new Set('rRnlLciyvwxFEGPoqsHhZzabTU'.split(''));
const LONG_WITHOUT_VALUE = new Set([
  'recursive',
  'dereference-recursive',
  'line-number',
  'files-with-matches',
  'files-without-match',
  'count',
  'ignore-case',
  'no-ignore-case',
  'invert-match',
  'word-regexp',
  'line-regexp',
  'fixed-strings',
  'extended-regexp',
  'basic-regexp',
  'perl-regexp',
  'only-matching',
  'quiet',
  'silent',
  'no-messages',
  'with-filename',
  'no-filename',
  'null',
  'null-data',
  'text',
  'byte-offset',
  'initial-tab',
  'color',
  'colour',
]);
export const MAX_NEEDLES = 16;
const MIN_NEEDLE_LENGTH = 3;

type Syntax = 'basic' | 'extended' | 'fixed';

interface ParsedGrep {
  readonly patterns: readonly string[];
  readonly syntax: Syntax;
  readonly ignoreCase: boolean;
  readonly unsafe: boolean;
}

function parse(command: string, args: readonly string[]): ParsedGrep {
  const takesValue = grepValueFlags();
  const explicit: string[] = [];
  let syntax: Syntax = command === 'fgrep' ? 'fixed' : command === 'egrep' ? 'extended' : 'basic';
  let ignoreCase = false;
  let unsafe = false;
  let positional: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === '--') {
      if (explicit.length === 0) positional ??= args[index + 1];
      break;
    }
    if (arg.startsWith('--')) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      const value = inline === undefined && takesValue.has(`--${name}`) ? args[++index] : inline;
      if (inline === undefined && !takesValue.has(`--${name}`) && !LONG_WITHOUT_VALUE.has(name))
        unsafe = true;
      if (name === 'regexp' && value !== undefined) explicit.push(value);
      else if (name === 'file' || name === 'invert-match') unsafe = true;
      else if (name === 'fixed-strings') syntax = 'fixed';
      else if (name === 'extended-regexp' || name === 'perl-regexp') syntax = 'extended';
      else if (name === 'basic-regexp') syntax = 'basic';
      else if (name === 'ignore-case') ignoreCase = true;
      else if (name === 'no-ignore-case') ignoreCase = false;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let at = 1; at < arg.length; at++) {
        const flag = arg[at] as string;
        if (takesValue.has(`-${flag}`)) {
          const value = at + 1 < arg.length ? arg.slice(at + 1) : args[++index];
          if (flag === 'e' && value !== undefined) explicit.push(value);
          if (flag === 'f') unsafe = true;
          break;
        }
        if (!SHORT_WITHOUT_VALUE.has(flag)) unsafe = true;
        if (flag === 'v') unsafe = true;
        else if (flag === 'F') syntax = 'fixed';
        else if (flag === 'E' || flag === 'P') syntax = 'extended';
        else if (flag === 'G') syntax = 'basic';
        else if (flag === 'i' || flag === 'y') ignoreCase = true;
      }
      continue;
    }
    if (explicit.length === 0 && positional === undefined) positional = arg;
  }
  const patterns = explicit.length > 0 ? explicit : positional === undefined ? [] : [positional];
  return {
    patterns: patterns.flatMap((pattern) => pattern.split('\n')),
    syntax,
    ignoreCase,
    unsafe,
  };
}

export function requiredRuns(
  pattern: string,
  syntax: Exclude<Syntax, 'fixed'>,
): readonly string[] | undefined {
  let body = pattern;
  if (body.startsWith('^')) body = body.slice(1);
  if (body.endsWith('$') && !body.endsWith('\\$')) body = body.slice(0, -1);
  if (/[\\|(){}?^$]/.test(body) || body.startsWith('*')) return undefined;
  const chars = [...body];
  const runs: string[] = [];
  let run = '';
  const end = () => {
    if (run) runs.push(run);
    run = '';
  };
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at] as string;
    const next = chars[at + 1];
    if (char === '[') {
      end();
      const first = chars[at + 1] === '^' || chars[at + 1] === '!' ? at + 2 : at + 1;
      const close = chars.indexOf(']', chars[first] === ']' ? first + 1 : first);
      if (close === -1 || /\[[:.=]/.test(chars.slice(at + 1, close + 1).join(''))) return undefined;
      at = close;
      continue;
    }
    if (char === '.') {
      end();
      continue;
    }
    if (char === '*' || (char === '+' && syntax === 'extended')) {
      end();
      continue;
    }
    if (next === '*') {
      end();
      continue;
    }
    run += char;
    if (next === '+' && syntax === 'extended') end();
  }
  end();
  return runs;
}

export function pageNeedle(runs: readonly string[], ignoreCase: boolean): string | undefined {
  const candidates = ignoreCase
    ? runs.flatMap((run) =>
        [...run].some((char) => char.charCodeAt(0) > 0x7f) ? [] : run.split(/[sk]/i),
      )
    : runs;
  const longest = candidates.reduce((best, run) => (run.length > best.length ? run : best), '');
  return longest.length >= MIN_NEEDLE_LENGTH ? longest : undefined;
}

export function grepNeedles(
  command: string,
  args: readonly string[],
): readonly string[] | undefined {
  const parsed = parse(command, args);
  if (parsed.unsafe || parsed.patterns.length === 0 || parsed.patterns.length > MAX_NEEDLES)
    return undefined;
  const needles: string[] = [];
  for (const pattern of parsed.patterns) {
    const runs = parsed.syntax === 'fixed' ? [pattern] : requiredRuns(pattern, parsed.syntax);
    const needle = runs === undefined ? undefined : pageNeedle(runs, parsed.ignoreCase);
    if (needle === undefined) return undefined;
    needles.push(needle);
  }
  return needles;
}
