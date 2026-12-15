import { posix } from 'node:path';
import shellQuote, { type ParseEntry } from 'shell-quote';
import type { OperationAttributes } from '../operation-tracing.ts';
import { pathArgs } from './extract-paths.ts';

const STAGE_BREAKS: ReadonlySet<string> = new Set([
  '|',
  '|&',
  '||',
  '&&',
  ';',
  ';;',
  '&',
  '(',
  ')',
  '<(',
  '>(',
]);

const READ_REDIRECT = '<';

function tokensOf(command: string): readonly ParseEntry[] | undefined {
  try {
    return shellQuote.parse(command, (name) => `$${name}`);
  } catch {
    return undefined;
  }
}

interface StageRedirect {
  readonly head: string | undefined;
  readonly path: string;
}

interface CommandOperands {
  readonly named: readonly string[];
  readonly redirectedTo: readonly StageRedirect[];
}

interface CommandStage {
  readonly words: string[];
  readonly redirects: readonly { readonly op: string; readonly target: string }[];
}

const WRITE_REDIRECTS: ReadonlySet<string> = new Set(['>', '>>', '>|', '&>', '&>>']);

function stagesOf(tokens: readonly ParseEntry[]): CommandStage[] {
  const stages: CommandStage[] = [];
  let words: string[] = [];
  let redirects: { op: string; target: string }[] = [];
  let redirect: string | undefined;
  const endStage = () => {
    stages.push({ words, redirects });
    words = [];
    redirects = [];
  };
  for (const token of tokens) {
    if (typeof token === 'string') {
      if (redirect === undefined) words.push(token);
      else redirects.push({ op: redirect, target: token });
      redirect = undefined;
      continue;
    }
    if ('op' in token && token.op === 'glob') {
      if (redirect === undefined) words.push(token.pattern);
      redirect = undefined;
    } else if ('op' in token && !STAGE_BREAKS.has(token.op)) {
      redirect = token.op;
    } else {
      endStage();
      redirect = undefined;
    }
  }
  endStage();
  return stages;
}

function commandOperands(command: string, cwd: string): CommandOperands {
  const named: string[] = [];
  const redirectedTo: StageRedirect[] = [];
  let dir = cwd;
  for (const { words, redirects } of stagesOf(tokensOf(command) ?? [])) {
    const [head] = words;
    for (const { op, target } of redirects) {
      if (op === READ_REDIRECT) named.push(posix.resolve(dir, target));
      else if (WRITE_REDIRECTS.has(op))
        redirectedTo.push({ head, path: posix.resolve(dir, target) });
    }
    if (head === undefined) continue;
    const paths = pathArgs({ command: head, args: words });
    if (head === 'cd') {
      if (paths.length === 1) dir = posix.resolve(dir, paths[0]);
    } else {
      for (const path of paths) named.push(posix.resolve(dir, path));
    }
  }
  return { named, redirectedTo };
}

export function namedOperandPaths(command: string, cwd: string): string[] {
  return [...commandOperands(command, cwd).named];
}

export function redirectedOutputPaths(command: string, cwd: string, head?: string): string[] {
  return commandOperands(command, cwd)
    .redirectedTo.filter((redirect) => head === undefined || redirect.head === head)
    .map((redirect) => redirect.path);
}

export type ExecSearch = NonNullable<OperationAttributes['exec_search']>;

const MAX_CLASSIFIED_COMMAND_CHARS = 4096;

const SEARCH_COMMANDS: ReadonlyMap<string, 'grep' | 'rg'> = new Map([
  ['grep', 'grep'],
  ['egrep', 'grep'],
  ['fgrep', 'grep'],
  ['rg', 'rg'],
]);
const SHELL_KEYWORDS: ReadonlySet<string> = new Set([
  '!',
  '{',
  'do',
  'elif',
  'else',
  'if',
  'then',
  'time',
  'until',
  'while',
]);
const RUNNER_VALUE_OPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['builtin', new Set()],
  ['command', new Set()],
  ['env', new Set(['-u'])],
  ['exec', new Set()],
  ['nice', new Set()],
  ['nohup', new Set()],
  ['timeout', new Set(['-k', '-s', '--kill-after', '--signal'])],
  ['xargs', new Set(['-I', '-d', '-n', '-P'])],
]);
const FIND_RUNS = /^-(exec|execdir|ok|okdir)$/;
const STRING_RUNNERS: ReadonlySet<string> = new Set(['.', 'alias', 'bash', 'eval', 'sh', 'source']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_LOOKUP = /^-[vV]$/;

function hidesCommand(word: string): boolean {
  return word.startsWith('$') || STRING_RUNNERS.has(posix.basename(word));
}

function substitutes(text: string): boolean {
  return text.includes('`') || text.includes('$(');
}

function hidesCommands(token: ParseEntry): boolean {
  if (typeof token === 'string') return substitutes(token);
  if ('op' in token) return token.op === 'glob' && substitutes(token.pattern);
  return true;
}

function commandsByLine(command: string): string | undefined {
  const lines: string[] = [];
  let line = '';
  let quote: string | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? '';
    if (quote === "'") {
      if (char === "'") quote = undefined;
    } else if (char === '\\') {
      const next = command[index + 1] ?? '';
      index += 1;
      line += next === '\n' ? ' ' : `${char}${next}`;
      continue;
    } else if (quote !== undefined) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '#' && line.trim() === '') {
      const end = command.indexOf('\n', index);
      index = (end === -1 ? command.length : end) - 1;
      continue;
    } else if (char === '\n') {
      lines.push(line);
      line = '';
      continue;
    } else if (command.startsWith('<<<', index)) {
      line += '<<<';
      index += 2;
      continue;
    } else if (command.startsWith('<<', index)) {
      return undefined;
    }
    line += char;
  }
  lines.push(line);
  return lines.join(';');
}

const RUNNER_OPERAND = /^(?:-.*|\d+(?:\.\d+)?[smhd]?)$/;

function runnerCommand(
  valueOptions: ReadonlySet<string>,
  words: readonly string[],
): readonly string[] | 'unknown' {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    if (valueOptions.has(word)) index += 1;
    else if (!RUNNER_OPERAND.test(word) && !ASSIGNMENT.test(word))
      return invokedWords(words.slice(index));
  }
  return [];
}

function findCommands(words: readonly string[]): readonly string[] | 'unknown' {
  const invoked: string[] = [];
  let clause: string[] | undefined;
  for (const word of [...words, ';']) {
    if (clause === undefined) {
      if (FIND_RUNS.test(word)) clause = [];
    } else if (word === ';' || word === '+') {
      const run = invokedWords(clause);
      if (run === 'unknown') return 'unknown';
      invoked.push(...run);
      clause = undefined;
    } else {
      clause.push(word);
    }
  }
  return invoked;
}

function invokedWords(words: readonly string[]): readonly string[] | 'unknown' {
  const start = words.findIndex((word) => !SHELL_KEYWORDS.has(word) && !ASSIGNMENT.test(word));
  if (start === -1) return [];
  const head = words[start] ?? '';
  if (head === 'function') return invokedWords(words.slice(start + 2));
  if (hidesCommand(head)) return 'unknown';
  const name = posix.basename(head);
  if (name === 'command' && COMMAND_LOOKUP.test(words[start + 1] ?? '')) return [];
  const valueOptions = RUNNER_VALUE_OPTIONS.get(name);
  if (valueOptions !== undefined) return runnerCommand(valueOptions, words.slice(start + 1));
  if (name === 'find') return findCommands(words.slice(start + 1));
  return [head];
}

export function execSearchOf(command: string): ExecSearch {
  if (command.length > MAX_CLASSIFIED_COMMAND_CHARS) return 'unknown';
  const lines = commandsByLine(command);
  const tokens = lines === undefined ? undefined : tokensOf(lines);
  if (tokens === undefined || tokens.some(hidesCommands)) return 'unknown';
  const found = new Set<'grep' | 'rg'>();
  for (const { words } of stagesOf(tokens)) {
    const invoked = invokedWords(words);
    if (invoked === 'unknown') return 'unknown';
    for (const word of invoked) {
      const search = SEARCH_COMMANDS.get(posix.basename(word));
      if (search !== undefined) found.add(search);
    }
  }
  if (found.size === 2) return 'grep+rg';
  return [...found][0] ?? 'none';
}
