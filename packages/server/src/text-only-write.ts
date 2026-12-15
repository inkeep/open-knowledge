import { applyByPrefixSuffix } from '@inkeep/openknowledge-core';
import { findNodeAtLocation, type Node, parseTree } from 'jsonc-parser';
import * as Y from 'yjs';
import { STAGED_SOURCE_ORIGIN } from './staged-write-origin.ts';
import { captureTransactionUpdate } from './transaction-update.ts';

const BYTE_ORDER_MARK = '﻿';
const SEPARATOR_CHARACTER = /^[ \t\r\n,]$/;
const BOARD_KEYS: ReadonlySet<string> = new Set([
  'type',
  'version',
  'source',
  'elements',
  'appState',
  'files',
]);
const MAX_CHILD_PAIRS_COMPARED = 250_000;
const BOARD_CONTAINERS = [
  { key: 'elements', type: 'array' },
  { key: 'appState', type: 'object' },
  { key: 'files', type: 'object' },
] as const;

interface BoardContainerSpans {
  readonly key: string;
  readonly open: number;
  readonly close: number;
  readonly children: readonly { readonly start: number; readonly end: number }[];
}

export function clearStaleFragment(document: Y.Doc): void {
  const fragment = document.getXmlFragment('default');
  if (fragment.length > 0) fragment.delete(0, fragment.length);
}

function isBoardRoot(root: Node): boolean {
  const type = findNodeAtLocation(root, ['type']);
  if (type !== undefined) return type.value === 'excalidraw';
  return (root.children ?? []).every((property) => {
    const key = property.children?.[0]?.value;
    return typeof key === 'string' && BOARD_KEYS.has(key);
  });
}

function boardContainers(text: string): BoardContainerSpans[] | undefined {
  const shift = text.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK.length : 0;
  const root = parseTree(text.slice(shift), [], { disallowComments: true });
  if (root?.type !== 'object' || !isBoardRoot(root)) return undefined;
  const containers: BoardContainerSpans[] = [];
  for (const { key, type } of BOARD_CONTAINERS) {
    const node = findNodeAtLocation(root, [key]);
    if (node?.type !== type) continue;
    const open = shift + node.offset + 1;
    const close = shift + node.offset + node.length - 1;
    if (text[open - 1] !== (type === 'array' ? '[' : '{')) continue;
    if (text[close] !== (type === 'array' ? ']' : '}')) continue;
    const children = (node.children ?? []).map((child) => ({
      start: shift + child.offset,
      end: shift + child.offset + child.length,
    }));
    containers.push({ key, open, close, children });
  }
  return containers.sort((left, right) => left.open - right.open);
}

function sharedContainers(
  current: readonly BoardContainerSpans[],
  next: readonly BoardContainerSpans[],
): (readonly [BoardContainerSpans, BoardContainerSpans])[] {
  const pairs = current.flatMap((container) => {
    const partner = next.find(({ key }) => key === container.key);
    return partner === undefined ? [] : [[container, partner] as const];
  });
  const inOrder = pairs.every(
    ([, partner], index) => index === 0 || pairs[index - 1][1].open < partner.open,
  );
  return inOrder ? pairs : pairs.filter(([container]) => container.key === 'elements');
}

function middleMatches(current: readonly string[], next: readonly string[]): [number, number][] {
  if (current.length * next.length > MAX_CHILD_PAIRS_COMPARED) return [];
  const width = next.length + 1;
  const lengths = new Uint32Array((current.length + 1) * width);
  for (let i = current.length - 1; i >= 0; i -= 1) {
    for (let j = next.length - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        current[i] === next[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < current.length && j < next.length) {
    if (current[i] === next[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function unchangedChildren(
  current: readonly string[],
  next: readonly string[],
): [number, number][] {
  let lead = 0;
  while (lead < current.length && lead < next.length && current[lead] === next[lead]) lead += 1;
  let trail = 0;
  while (
    trail < current.length - lead &&
    trail < next.length - lead &&
    current[current.length - 1 - trail] === next[next.length - 1 - trail]
  ) {
    trail += 1;
  }
  const middle = middleMatches(
    current.slice(lead, current.length - trail),
    next.slice(lead, next.length - trail),
  ).map(([i, j]): [number, number] => [i + lead, j + lead]);
  const leading = Array.from({ length: lead }, (_, index): [number, number] => [index, index]);
  const trailing = Array.from({ length: trail }, (_, index): [number, number] => [
    current.length - trail + index,
    next.length - trail + index,
  ]);
  return [...leading, ...middle, ...trailing];
}

function replaceSpan(ytext: Y.Text, start: number, removed: string, inserted: string): void {
  if (removed === inserted) return;
  if (removed.length > 0) ytext.delete(start, removed.length);
  if (inserted.length > 0) ytext.insert(start, inserted);
}

function replaceBetweenSeparators(
  ytext: Y.Text,
  currentText: string,
  currentRange: readonly [number, number],
  newText: string,
  nextRange: readonly [number, number],
): void {
  let [start, removedEnd] = currentRange;
  let [nextStart, insertedEnd] = nextRange;
  while (
    start < removedEnd &&
    nextStart < insertedEnd &&
    currentText[start] === newText[nextStart] &&
    SEPARATOR_CHARACTER.test(currentText[start])
  ) {
    start += 1;
    nextStart += 1;
  }
  while (
    removedEnd > start &&
    insertedEnd > nextStart &&
    currentText[removedEnd - 1] === newText[insertedEnd - 1] &&
    SEPARATOR_CHARACTER.test(currentText[removedEnd - 1])
  ) {
    removedEnd -= 1;
    insertedEnd -= 1;
  }
  replaceSpan(
    ytext,
    start,
    currentText.slice(start, removedEnd),
    newText.slice(nextStart, insertedEnd),
  );
}

function replaceChangedChildren(
  ytext: Y.Text,
  currentText: string,
  current: BoardContainerSpans,
  newText: string,
  next: BoardContainerSpans,
): void {
  const texts = (text: string, spans: BoardContainerSpans) =>
    spans.children.map((child) => text.slice(child.start, child.end));
  const anchors: (readonly [number, number])[] = [
    [-1, -1],
    ...unchangedChildren(texts(currentText, current), texts(newText, next)),
    [current.children.length, next.children.length],
  ];
  const after = (spans: BoardContainerSpans, index: number) =>
    index < 0 ? spans.open : spans.children[index].end;
  const before = (spans: BoardContainerSpans, index: number) =>
    index >= spans.children.length ? spans.close : spans.children[index].start;
  for (let anchor = anchors.length - 2; anchor >= 0; anchor -= 1) {
    const [currentFrom, nextFrom] = anchors[anchor];
    const [currentTo, nextTo] = anchors[anchor + 1];
    replaceBetweenSeparators(
      ytext,
      currentText,
      [after(current, currentFrom), before(current, currentTo)],
      newText,
      [after(next, nextFrom), before(next, nextTo)],
    );
  }
}

export function applyTextOnlySource(ytext: Y.Text, currentText: string, newText: string): void {
  if (currentText === newText) return;
  const current = boardContainers(currentText);
  const next = boardContainers(newText);
  const pairs = current === undefined || next === undefined ? [] : sharedContainers(current, next);
  let state = currentText;
  const replaceOutside = (
    currentFrom: number,
    currentTo: number,
    nextFrom: number,
    nextTo: number,
  ) => {
    const target =
      state.slice(0, currentFrom) + newText.slice(nextFrom, nextTo) + state.slice(currentTo);
    applyByPrefixSuffix(ytext, state, target);
    state = target;
  };
  let currentTo = currentText.length;
  let nextTo = newText.length;
  for (let index = pairs.length - 1; index >= 0; index -= 1) {
    const [currentContainer, nextContainer] = pairs[index];
    replaceOutside(currentContainer.close, currentTo, nextContainer.close, nextTo);
    replaceChangedChildren(ytext, currentText, currentContainer, newText, nextContainer);
    state =
      state.slice(0, currentContainer.open) +
      newText.slice(nextContainer.open, nextContainer.close) +
      state.slice(currentContainer.close);
    currentTo = currentContainer.open;
    nextTo = nextContainer.open;
  }
  replaceOutside(0, currentTo, 0, nextTo);
  applyByPrefixSuffix(ytext, ytext.toString(), newText);
}

export function writeTextOnlyContent(document: Y.Doc, content: string): void {
  const ytext = document.getText('source');
  applyTextOnlySource(ytext, ytext.toString(), content);
  clearStaleFragment(document);
}

export function stageTextOnlyContentInto(doc: Y.Doc, content: string): Uint8Array {
  const update = captureTransactionUpdate(doc, () =>
    doc.transact(() => {
      writeTextOnlyContent(doc, content);
    }, STAGED_SOURCE_ORIGIN),
  );
  if (doc.getText('source').toString() !== content) {
    throw new Error('Staged file content did not preserve source bytes');
  }
  return update;
}

export function stageTextOnlyContent(
  previous: Uint8Array | undefined,
  content: string,
): Uint8Array {
  const staged = new Y.Doc();
  try {
    if (previous) Y.applyUpdate(staged, previous);
    stageTextOnlyContentInto(staged, content);
    return Y.encodeStateAsUpdate(staged);
  } finally {
    staged.destroy();
  }
}
