const fold = new Uint16Array(65536);
const aliases = new Map<number, number[]>();
for (let code = 0; code < fold.length; code++) {
  const upper = String.fromCharCode(code).toUpperCase();
  const key = upper.charCodeAt(0);
  fold[code] = upper.length !== 1 || (code >= 128 && key < 128) ? code : key;
  if (fold[code] !== code) {
    const group = aliases.get(key);
    if (group) group.push(code);
    else aliases.set(key, [key, code]);
  }
}

const STAR = -1;
const ANY = -2;
type Range = readonly [number, number];
type Bracket = { negated: boolean; singles: number[]; ranges: Range[] };
type Token = number | Bracket;
type Segment = Token[];
type Rule = { rank: number; directoryOnly: boolean } & (
  | { basename: Segment }
  | { parts: (Segment | '**')[] }
);

function asciiRange(from: string, to = from): Range {
  return [from.charCodeAt(0), to.charCodeAt(0)];
}

const digits = asciiRange('0', '9');
const lower = asciiRange('a', 'z');
const upper = asciiRange('A', 'Z');
const posix = new Map<string, readonly Range[]>([
  ['alnum', [digits, upper, lower]],
  ['alpha', [upper, lower]],
  ['blank', [asciiRange('\t'), asciiRange(' ')]],
  ['cntrl', [asciiRange('\0', '\x1f'), asciiRange('\x7f')]],
  ['digit', [digits]],
  ['graph', [asciiRange('!', '~')]],
  ['lower', [lower]],
  ['print', [asciiRange(' ', '~')]],
  [
    'punct',
    [asciiRange('!', '/'), asciiRange(':', '@'), asciiRange('[', '`'), asciiRange('{', '~')],
  ],
  ['space', [asciiRange('\t', '\n'), asciiRange('\r'), asciiRange(' ')]],
  ['upper', [upper]],
  ['xdigit', [digits, asciiRange('A', 'F'), asciiRange('a', 'f')]],
]);

function readBracket(pattern: string, start: number) {
  const negated = pattern[start] === '!' || pattern[start] === '^';
  const singles: number[] = [];
  const ranges: Range[] = [];
  let close = -1;
  let i = negated ? start + 1 : start;
  while (i < pattern.length) {
    if (pattern[i] === ']' && singles.length + ranges.length) {
      return { token: { negated, singles, ranges }, end: i };
    }
    if (pattern.startsWith('[:', i)) {
      if (close < i + 2) close = pattern.indexOf(']', i + 2);
      if (close === -1) return null;
      if (close > i + 2 && pattern[close - 1] === ':') {
        const members = posix.get(pattern.slice(i + 2, close - 1));
        if (!members) return null;
        ranges.push(...members);
        i = close + 1;
        continue;
      }
      singles.push(pattern.charCodeAt(i++));
      continue;
    }
    if (pattern[i] === '\\') i++;
    const low = pattern.charCodeAt(i++);
    if (pattern[i] === '-' && pattern[i + 1] !== ']') {
      i++;
      if (pattern[i] === '\\') i++;
      const high = pattern.charCodeAt(i++);
      if (high < low) singles.push(low);
      else ranges.push([low, high]);
    } else {
      singles.push(low);
    }
  }
  return null;
}

function compile(line: string, index: number): Rule | null {
  if (line.startsWith('#')) return null;
  const exception = line.startsWith('!');
  const rank = exception ? -index : index;
  const directoryOnly = line.endsWith('/');
  const pattern = line.slice(exception ? 1 : 0, directoryOnly ? -1 : undefined);
  const anchored = pattern.includes('/');
  const parts: (Segment | '**')[] = [];
  let tokens: Segment = [];
  let start = pattern.startsWith('/') ? 1 : 0;
  for (let i = start; i <= pattern.length; i++) {
    let escapedSlash = false;
    if (pattern[i] === '\\') {
      if (++i === pattern.length) return null;
      if (pattern[i] !== '/') {
        tokens.push(fold[pattern.charCodeAt(i)]);
        continue;
      }
      escapedSlash = true;
    }
    if (i === pattern.length || pattern[i] === '/') {
      if (!tokens.length) return null;
      if (!anchored) return { rank, directoryOnly, basename: tokens };
      if (tokens.length === 1 && pattern.startsWith('**', start)) {
        if (parts.at(-1) !== '**') parts.push('**');
        if (i === pattern.length || escapedSlash) parts.push(tokens);
      } else {
        parts.push(tokens);
      }
      tokens = [];
      start = i + 1;
    } else if (pattern[i] === '[') {
      const bracket = readBracket(pattern, i + 1);
      if (!bracket) return null;
      tokens.push(bracket.token);
      i = bracket.end;
    } else if (pattern[i] === '*') {
      if (tokens.at(-1) !== STAR) tokens.push(STAR);
    } else if (pattern[i] === '?') {
      tokens.push(ANY);
    } else {
      tokens.push(fold[pattern.charCodeAt(i)]);
    }
  }
  return { rank, directoryOnly, parts };
}

function matchesAtom(token: Token, code: number): boolean {
  const key = fold[code];
  if (typeof token === 'number') return token === ANY || token === key;
  for (const single of token.singles) {
    if (fold[single] === key) return !token.negated;
  }
  const choices = aliases.get(key);
  for (const [low, high] of token.ranges) {
    if (code >= low && code <= high) return !token.negated;
    if (choices) {
      for (const other of choices) {
        if (other >= low && other <= high) return !token.negated;
      }
    }
  }
  return token.negated;
}

function accepts(tokens: Segment, name: string, row: Uint8Array): boolean {
  const firstStar = tokens.indexOf(STAR);
  if (firstStar < 0 && tokens.length !== name.length) return false;
  const head = firstStar < 0 ? tokens.length : firstStar;
  for (let i = 0; i < head; i++) {
    if (i >= name.length || !matchesAtom(tokens[i], name.charCodeAt(i))) return false;
  }
  if (firstStar < 0) return true;
  let tail = tokens.length - 1;
  for (let i = name.length - 1; tokens[tail] !== STAR; i--, tail--) {
    if (i < head || !matchesAtom(tokens[tail], name.charCodeAt(i))) return false;
  }
  if (head === tail) return true;

  row.fill(0, 1, name.length + 1);
  row[0] = 1;
  for (const token of tokens) {
    if (token === STAR) {
      for (let i = 1; i <= name.length; i++) row[i] |= row[i - 1];
    } else {
      for (let i = name.length; i >= 1; i--) {
        row[i] = row[i - 1] && Number(matchesAtom(token, name.charCodeAt(i - 1)));
      }
      row[0] = 0;
    }
  }
  return row[name.length] === 1;
}

function windowsPath(input: string): string {
  if (input.startsWith('\\\\?\\')) return input;
  for (const char of input) {
    if (char < ' ' || '"<>|'.includes(char)) return input;
  }
  return input.replaceAll('\\', '/');
}

function relativePath(input: string): string {
  if (typeof input !== 'string') throw new TypeError(`path must be a string, but got \`${input}\``);
  if (!input) throw new TypeError('path must not be empty');
  const windows = process.platform === 'win32';
  const path = windows ? windowsPath(input) : input;
  if (/^\.*\/|^\.+$/.test(path) || (windows && /^[a-z]:\//i.test(path))) {
    throw new RangeError(`path should be a \`path.relative()\`d string, but got "${input}"`);
  }
  return path;
}

type Source = { prefix: string; depth: number; rules: Rule[] };
type SameDirectory = (stored: string, requested: string) => boolean;

function matchesSource(prefix: string, path: string, sameDirectory?: SameDirectory): boolean {
  if (path.startsWith(prefix)) return true;
  if (!sameDirectory || path[prefix.length - 1] !== '/') return false;
  for (let i = 0; i < prefix.length; i++) {
    if (fold[prefix.charCodeAt(i)] !== fold[path.charCodeAt(i)]) return false;
  }
  return sameDirectory(prefix.slice(0, -1), path.slice(0, prefix.length - 1));
}

function ignores(sources: Source[], path: string, sameDirectory?: SameDirectory): boolean {
  const directory = path.endsWith('/');
  const names = (directory ? path.slice(0, -1) : path).split('/');
  const winners = new Int32Array(names.length + 1);
  const states = new Uint8Array(names.length + 1);
  const row = new Uint8Array(path.length + 1);
  for (const { prefix, depth, rules } of sources) {
    if (depth >= names.length || !matchesSource(prefix, path, sameDirectory)) continue;
    for (const rule of rules) {
      const end = rule.directoryOnly && !directory ? names.length - 1 : names.length;
      if (end <= depth) continue;
      if ('basename' in rule) {
        for (let j = depth + 1; j <= end; j++) {
          if (accepts(rule.basename, names[j - 1], row)) winners[j] = rule.rank;
        }
        continue;
      }
      states.fill(0);
      states[depth] = 1;
      for (const part of rule.parts) {
        if (part === '**') {
          for (let j = depth + 1; j <= end; j++) states[j] |= states[j - 1];
        } else {
          for (let j = end; j > depth; j--) {
            states[j] = states[j - 1] && Number(accepts(part, names[j - 1], row));
          }
          states[depth] = 0;
        }
      }
      for (let j = depth + 1; j <= end; j++) {
        if (states[j]) winners[j] = rule.rank;
      }
    }
  }
  return winners.some((winner) => winner > 0);
}

export function createGitignoreMatcher(sameDirectory?: SameDirectory) {
  const sources: Source[] = [];
  let line = 0;
  return {
    add(patterns: readonly string[], directory = ''): void {
      const prefix = directory === '' ? '' : `${directory}/`;
      const depth = directory === '' ? 0 : directory.split('/').length;
      const rules: Rule[] = [];
      for (const pattern of patterns) {
        const rule = compile(pattern, ++line);
        if (rule) rules.push(rule);
      }
      if (rules.length > 0) sources.push({ prefix, depth, rules });
    },
    ignores(path: string): boolean {
      return ignores(sources, relativePath(path), sameDirectory);
    },
  };
}
