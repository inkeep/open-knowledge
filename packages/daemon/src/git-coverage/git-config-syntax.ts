export interface GitConfigEntry {
  readonly key: string;
  readonly value: string | null;
}

interface Read<T> {
  readonly result: T;
  readonly end: number;
}

const SPACE = new Set([' ', '\t', '\r', '\n']);
const BLANK = new Set([' ', '\t']);
const ESCAPED: ReadonlyMap<string, string> = new Map([
  ['t', '\t'],
  ['b', '\b'],
  ['n', '\n'],
  ['\\', '\\'],
  ['"', '"'],
]);

export function parseGitConfig(source: string): GitConfigEntry[] | null {
  const text = source.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  const entries: GitConfigEntry[] = [];
  let section = '';
  let at = 0;
  while (at < text.length) {
    const c = text[at];
    if (SPACE.has(c)) {
      at += 1;
    } else if (c === '#' || c === ';') {
      at = lineEnd(text, at);
    } else if (c === '[') {
      const header = readHeader(text, at + 1);
      if (header === null) return null;
      section = header.result;
      at = header.end;
    } else if (/[A-Za-z]/.test(c)) {
      const variable = readVariable(text, at);
      if (variable === null) return null;
      const { name, value } = variable.result;
      entries.push({ key: section === '' ? name : `${section}.${name}`, value });
      at = variable.end;
    } else {
      return null;
    }
  }
  return entries;
}

function readHeader(text: string, start: number): Read<string> | null {
  let at = start;
  while (at < text.length && /[A-Za-z0-9.-]/.test(text[at])) at += 1;
  const name = text.slice(start, at).toLowerCase();
  if (name === '') return null;
  if (text[at] === ']') return { result: name, end: at + 1 };
  if (!BLANK.has(text[at])) return null;
  while (BLANK.has(text[at])) at += 1;
  if (text[at] !== '"') return null;
  at += 1;
  let subsection = '';
  for (;;) {
    const c = text[at];
    if (c === undefined || c === '\n') return null;
    if (c === '"') break;
    if (c === '\\') {
      at += 1;
      const escaped = text[at];
      if (escaped === undefined || escaped === '\n') return null;
      subsection += escaped;
    } else {
      subsection += c;
    }
    at += 1;
  }
  if (text[at + 1] !== ']') return null;
  return { result: `${name}.${subsection}`, end: at + 2 };
}

function readVariable(
  text: string,
  start: number,
): Read<{ readonly name: string; readonly value: string | null }> | null {
  let at = start;
  while (at < text.length && /[A-Za-z0-9-]/.test(text[at])) at += 1;
  const name = text.slice(start, at).toLowerCase();
  while (BLANK.has(text[at])) at += 1;
  if (at >= text.length || text[at] === '\n') return { result: { name, value: null }, end: at };
  if (text[at] !== '=') return null;
  const value = readValue(text, at + 1);
  return value === null ? null : { result: { name, value: value.result }, end: value.end };
}

function readValue(text: string, start: number): Read<string> | null {
  let value = '';
  let spaces = 0;
  let quoted = false;
  let at = start;
  const append = (c: string): void => {
    value += ' '.repeat(spaces) + c;
    spaces = 0;
  };
  for (;;) {
    const c = text[at];
    if (c === undefined || c === '\n') return quoted ? null : { result: value, end: at };
    at += 1;
    if (!quoted && SPACE.has(c)) {
      if (value !== '') spaces += 1;
    } else if (!quoted && (c === '#' || c === ';')) {
      return { result: value, end: lineEnd(text, at) };
    } else if (c === '\\') {
      const escaped = text[at] ?? '\n';
      at += 1;
      if (escaped === '\n') continue;
      const replacement = ESCAPED.get(escaped);
      if (replacement === undefined) return null;
      append(replacement);
    } else if (c === '"') {
      quoted = !quoted;
    } else {
      append(c);
    }
  }
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
}
