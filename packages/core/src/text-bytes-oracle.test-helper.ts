type FixtureLineEnding = '\n' | '\r\n';

export interface TextBytesFixture {
  readonly name: string;
  readonly fileName: string;
  readonly text: string;
  readonly lineEnding: FixtureLineEnding;
}

export const TEXT_BYTES_FIXTURES = [
  {
    name: 'CRLF',
    fileName: 'crlf.ts',
    text: 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n',
    lineEnding: '\r\n',
  },
  {
    name: 'BOM',
    fileName: 'bom.txt',
    text: '﻿first\nsecond\nthird\n',
    lineEnding: '\n',
  },
  {
    name: 'BOM plus CRLF',
    fileName: 'bom-crlf.txt',
    text: '﻿alpha\r\nbeta\r\ngamma\r\n',
    lineEnding: '\r\n',
  },
  {
    name: 'tabs',
    fileName: 'Makefile',
    text: 'all: app\napp:\n\tcc -o app main.c\n\tstrip app\n',
    lineEnding: '\n',
  },
  {
    name: 'no final newline',
    fileName: 'no-final-newline.txt',
    text: 'one\ntwo\nthree',
    lineEnding: '\n',
  },
  {
    name: 'mixed endings',
    fileName: 'mixed.txt',
    text: 'lf one\ncrlf one\r\nlf two\ncrlf two\r\ncrlf three\r\n',
    lineEnding: '\r\n',
  },
  {
    name: 'emoji',
    fileName: 'emoji.txt',
    text: 'smile 😀 here\nnext line\n',
    lineEnding: '\n',
  },
] as const satisfies readonly TextBytesFixture[];

export type TextBytesFixtureName = (typeof TEXT_BYTES_FIXTURES)[number]['name'];

export interface TextBytesEdit {
  readonly search: string;
  readonly replacement: string;
  readonly appended: string;
  readonly prepended: string;
}

export const TEXT_BYTES_EDITS: Readonly<Record<TextBytesFixtureName, TextBytesEdit>> = {
  CRLF: {
    search: 'b = 2',
    replacement: 'b = 20',
    appended: 'const d = 4;\r\n',
    prepended: 'const z = 0;\r\n',
  },
  BOM: { search: 'first', replacement: 'FIRST', appended: 'fourth\n', prepended: 'zeroth\n' },
  'BOM plus CRLF': {
    search: 'alpha',
    replacement: 'ALPHA',
    appended: 'delta\r\n',
    prepended: 'omega\r\n',
  },
  tabs: {
    search: 'strip app',
    replacement: 'strip -s app',
    appended: '\tls app\n',
    prepended: '.PHONY: all\n',
  },
  'no final newline': {
    search: 'three',
    replacement: 'THREE',
    appended: 'four',
    prepended: 'zero\n',
  },
  'mixed endings': {
    search: 'crlf two',
    replacement: 'crlf 2',
    appended: 'crlf four\r\n',
    prepended: 'lf zero\n',
  },
  emoji: { search: '😀', replacement: '😁', appended: 'tail 😀\n', prepended: 'head 😀\n' },
};

const YAML_DOCUMENTS_FIXTURE = {
  name: 'YAML documents',
  fileName: 'documents.yaml',
  text: '---\n- name: first\n- kind: a\n---\nname: second\nkind: b\n',
  lineEnding: '\n',
} as const satisfies TextBytesFixture;

const YAML_DOCUMENTS_EDIT: TextBytesEdit = {
  search: 'kind: a',
  replacement: 'kind: A',
  appended: '---\nname: third\n',
  prepended: '---\n- name: zero\n',
};

export interface TextWriteCase {
  readonly fixture: TextBytesFixture;
  readonly edit: TextBytesEdit;
}

export const TEXT_WRITE_CASES: readonly TextWriteCase[] = [
  ...TEXT_BYTES_FIXTURES.map((fixture) => ({ fixture, edit: TEXT_BYTES_EDITS[fixture.name] })),
  { fixture: YAML_DOCUMENTS_FIXTURE, edit: YAML_DOCUMENTS_EDIT },
];

interface LineSpan {
  readonly start: number;
  readonly contentEnd: number;
}

function lineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue;
    const contentEnd = index > start && text[index - 1] === '\r' ? index - 1 : index;
    spans.push({ start, contentEnd });
    start = index + 1;
  }
  spans.push({ start, contentEnd: text.length });
  return spans;
}

function lineSpan(text: string, line: number): LineSpan {
  const span = lineSpans(text)[line - 1];
  if (span === undefined) throw new Error(`the text has no line ${line}`);
  return span;
}

export function lineContents(text: string): string[] {
  return lineSpans(text).map((span) => text.slice(span.start, span.contentEnd));
}

export function lineEndIndex(text: string, line: number): number {
  return lineSpan(text, line).contentEnd;
}

export function typedAtLineEnd(text: string, line: number, typed: string): string {
  const { contentEnd } = lineSpan(text, line);
  return text.slice(0, contentEnd) + typed + text.slice(contentEnd);
}

export function enteredAtLineEnd(fixture: TextBytesFixture, text: string, line: number): string {
  return typedAtLineEnd(text, line, fixture.lineEnding);
}

export function replacedOnce(text: string, search: string, replacement: string): string {
  const at = text.indexOf(search);
  if (at < 0) throw new Error(`the text does not contain ${JSON.stringify(search)}`);
  return text.slice(0, at) + replacement + text.slice(at + search.length);
}
