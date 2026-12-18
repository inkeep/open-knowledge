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

interface PathNode {
  readonly name: string;
  readonly parent: PathNode | undefined;
  children: PathNode | Map<string, PathNode> | undefined;
}

interface StageRedirect {
  readonly head: string | undefined;
  readonly node: PathNode;
}

interface CommandOperands {
  readonly root: PathNode;
  readonly named: ReadonlySet<PathNode>;
  readonly redirectedTo: readonly StageRedirect[];
}

function existingChildOf(node: PathNode, name: string): PathNode | undefined {
  const { children } = node;
  if (children instanceof Map) return children.get(name);
  return children?.name === name ? children : undefined;
}

function childOf(node: PathNode, name: string): PathNode {
  const known = existingChildOf(node, name);
  if (known !== undefined) return known;
  const child: PathNode = { name, parent: node, children: undefined };
  const { children } = node;
  if (children === undefined) node.children = child;
  else if (children instanceof Map) children.set(name, child);
  else
    node.children = new Map([
      [children.name, children],
      [name, child],
    ]);
  return child;
}

function resolvedFrom(root: PathNode, dir: PathNode, path: string): PathNode {
  let node = path.startsWith('/') ? root : dir;
  for (const name of path.split('/')) {
    if (name === '..') node = node.parent ?? root;
    else if (name !== '' && name !== '.') node = childOf(node, name);
  }
  return node;
}

function nodeAt(root: PathNode, path: string): PathNode | undefined {
  if (path === '/') return root;
  if (!path.startsWith('/')) return undefined;
  let node = root;
  for (const name of path.slice(1).split('/')) {
    const child = existingChildOf(node, name);
    if (child === undefined) return undefined;
    node = child;
  }
  return node;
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
  const root: PathNode = { name: '', parent: undefined, children: undefined };
  const named = new Set<PathNode>();
  const redirectedTo: StageRedirect[] = [];
  let dir = resolvedFrom(root, root, posix.resolve(cwd));
  for (const { words, redirects } of stagesOf(tokensOf(command) ?? [])) {
    const [head] = words;
    for (const { op, target } of redirects) {
      if (op === READ_REDIRECT) named.add(resolvedFrom(root, dir, target));
      else if (WRITE_REDIRECTS.has(op))
        redirectedTo.push({ head, node: resolvedFrom(root, dir, target) });
    }
    if (head === undefined) continue;
    const paths = pathArgs({ command: head, args: words });
    if (head === 'cd') {
      if (paths.length === 1) dir = resolvedFrom(root, dir, paths[0]);
    } else {
      for (const path of paths) named.add(resolvedFrom(root, dir, path));
    }
  }
  return { root, named, redirectedTo };
}

interface SuffixNode {
  readonly children: Map<string, SuffixNode>;
  spells: string | undefined;
  owner: PathNode | undefined;
  shared: boolean;
}

function suffixNode(): SuffixNode {
  return { children: new Map(), spells: undefined, owner: undefined, shared: false };
}

function suffixChildOf(node: SuffixNode, name: string): SuffixNode {
  const known = node.children.get(name);
  if (known !== undefined) return known;
  const child = suffixNode();
  node.children.set(name, child);
  return child;
}

function namesFromTheEnd(path: string): string[] {
  return path.split('/').slice(1).reverse();
}

export type OperandEnding =
  | { readonly kind: 'no-operand' }
  | { readonly kind: 'operand'; readonly listedPath: string | undefined };

export interface OperandEndings {
  endingIn(ending: string): OperandEnding;
}

const NO_OPERAND: OperandEnding = { kind: 'no-operand' };

function endingsOf(named: ReadonlySet<PathNode>, paths: Iterable<string>): OperandEndings {
  const suffixes = suffixNode();
  for (const path of paths) {
    let node = suffixes;
    for (const name of namesFromTheEnd(path)) node = suffixChildOf(node, name);
    if (path.startsWith('/')) node.spells = path;
  }
  const spelled = new Map<PathNode, string>();
  for (const operand of named) {
    let suffix = suffixes;
    let at = operand;
    while (at.parent !== undefined) {
      const next = suffix.children.get(at.name);
      if (next === undefined) break;
      suffix = next;
      if (suffix.owner === undefined) suffix.owner = operand;
      else suffix.shared = true;
      at = at.parent;
    }
    if (at.parent === undefined && suffix.spells !== undefined) spelled.set(operand, suffix.spells);
  }
  const found = (suffix: string): SuffixNode | undefined => {
    if (!suffix.startsWith('/')) return undefined;
    let node = suffixes;
    for (const name of namesFromTheEnd(suffix)) {
      const next = node.children.get(name);
      if (next === undefined) return undefined;
      node = next;
    }
    return node;
  };
  return {
    endingIn: (ending) => {
      const node = found(ending);
      if (node?.owner === undefined) return NO_OPERAND;
      return { kind: 'operand', listedPath: node.shared ? undefined : spelled.get(node.owner) };
    },
  };
}

interface ReasonNode {
  readonly children: Map<string, ReasonNode>;
  reason: string | undefined;
}

export function indexAssetReasons(reasons: ReadonlyMap<string, string>) {
  const root: ReasonNode = { children: new Map(), reason: undefined };
  for (const [path, reason] of reasons) {
    let node = root;
    for (const name of path.split('/').reverse()) {
      let child = node.children.get(name);
      if (child === undefined) {
        child = { children: new Map(), reason };
        node.children.set(name, child);
      } else if (child.reason !== reason) {
        child.reason = undefined;
      }
      node = child;
    }
  }

  return (tail: string): string | undefined => {
    let node = root;
    for (const name of tail.split('/').reverse()) {
      const child = node.children.get(name);
      if (child === undefined) return undefined;
      node = child;
    }
    return node.reason;
  };
}

export interface NamedOperands {
  has(path: string): boolean;
  endingsOf(paths: Iterable<string>): OperandEndings;
}

export function namedOperands(command: string, cwd: string): NamedOperands {
  const { root, named } = commandOperands(command, cwd);
  return {
    has: (path) => {
      const node = nodeAt(root, path);
      return node !== undefined && named.has(node);
    },
    endingsOf: (paths) => endingsOf(named, paths),
  };
}

export function redirectsOutputTo(
  command: string,
  cwd: string,
  path: string,
  head?: string,
): boolean {
  const { root, redirectedTo } = commandOperands(command, cwd);
  const target = nodeAt(root, path);
  return redirectedTo.some(
    (redirect) => redirect.node === target && (head === undefined || redirect.head === head),
  );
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
