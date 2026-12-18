import { isDeepStrictEqual } from 'node:util';
import {
  documentBodyLineEnding,
  type LfProjection,
  type LineEnding,
  type MarkdownManager,
  type ParserContextLayers,
  parsedBodyOf,
  projectToLf,
  type SerializeCallOptions,
  spellLineEndings,
  splitDocumentHeadBom,
} from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { diffChars } from 'diff';
import type { Nodes, PhrasingContent, RootContent } from 'mdast';
import { copyDetachedFromSource } from './detached-string.ts';
import type { MapDrivenSpliceMemoSkipReason } from './metrics.ts';

export interface MapDrivenSplice {
  readonly spliceStart: number;
  readonly spliceEnd: number;
  readonly newSlice: string;
  readonly keepsOtherBlockSpelling?: true;
}

export function computeCapturedSourceSplice(
  currentText: string,
  edit: { block: number; child: number; start: number; removed: number; inserted: string },
  ordinary: MapDrivenSplice | null,
  incoming: JSONContent,
  canonicalWitness: string | undefined,
  mdManager: MarkdownManager,
  parseEditor: (body: string) => JSONContent,
  onTrialParseRejected: () => void,
): MapDrivenSplice | null {
  const parsed = <T>(parse: () => T): T | undefined => {
    try {
      return parse();
    } catch {
      onTrialParseRejected();
      return undefined;
    }
  };
  const rawBody = parsedBodyOf(currentText);
  const offset = currentText.length - rawBody.length;
  const projection = projectToLf(rawBody);
  const { source, hadBom } = splitDocumentHeadBom(projection.text);
  const rawOffset = (lfOffset: number) =>
    offset + projection.toRawOffset(Number(hadBom) + lfOffset);
  const blocks = parsed(() => mdManager.parseToEditorMdast(source))?.children;
  if (!blocks) return null;
  const editorBlockOf = matchFilledBlocks(blocks, incoming.content ?? []);
  if (!editorBlockOf) return null;
  const target = locateTextEdit(incoming.content?.[edit.block]?.content ?? [], edit);
  if (!target) return null;
  const paragraph = blocks[editorBlockOf.indexOf(edit.block)];
  if (paragraph?.type !== 'paragraph') return null;
  let textAt = 0;
  const leaf = paragraph.children.find((node) => {
    const startsAtTarget = node.type === 'text' && textAt === target.textOffset;
    textAt += inlineTextLength(node);
    return startsAtTarget;
  });
  if (leaf?.type !== 'text' || /[\r\n]/.test(leaf.value)) return null;
  const start = leaf.position?.start.offset;
  const end = leaf.position?.end.offset;
  if (start === undefined || end === undefined || source.slice(start, end) !== leaf.value)
    return null;
  const nextText =
    leaf.value.slice(0, target.start) +
    edit.inserted +
    leaf.value.slice(target.start + edit.removed);
  const editedLeaf = incoming.content?.[edit.block]?.content?.[target.child];
  if (
    target.start + edit.removed > leaf.value.length ||
    editedLeaf?.type !== 'text' ||
    editedLeaf.text !== nextText
  )
    return null;

  const ending = documentBodyLineEnding(currentText);
  const respells = (s: string) => spellLineEndings(s, ending) !== s;
  let last = offset;
  let atRisk = false;
  for (const [i, block] of blocks.entries()) {
    if (block.type !== 'paragraph') continue;
    const atoms = (incoming.content?.[editorBlockOf[i] ?? -1]?.content ?? []).filter(
      (node) => node.type !== 'text',
    );
    const elements = block.children.filter((node) => inlineTextLength(node) === 0);
    if (atoms.length !== elements.length) continue;
    for (const [j, node] of elements.entries()) {
      const atom = atoms[j];
      if (
        node.type !== 'mdxJsxTextElement' ||
        atom?.type !== 'jsxInline' ||
        atom.attrs?.sourceDirty !== false ||
        !atom.attrs.componentName
      )
        continue;
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return null;
      const left = rawOffset(from);
      const right = rawOffset(to);
      const captured = currentText.slice(left, right);
      if (atom.attrs.sourceRaw !== captured || !respells(captured)) continue;
      if (respells(currentText.slice(last, left))) return null;
      last = right;
      if (!ordinary || (ordinary.spliceStart < right && left < ordinary.spliceEnd)) atRisk = true;
    }
  }
  if (!atRisk || respells(currentText.slice(last))) return null;

  const before = parsed(() => parseEditor(rawBody));
  if (!before) return null;
  if (canonicalWitness !== undefined && mdManager.serialize(before) !== canonicalWitness)
    return null;
  const beforeLeaf = before.content?.[edit.block]?.content?.[target.child];
  if (beforeLeaf?.type !== 'text' || beforeLeaf.text !== leaf.value) return null;
  beforeLeaf.text = nextText;
  const incomingContent = stringifyIgnorePosition(incoming.content);
  const matchesIncoming = (model: JSONContent) =>
    stringifyIgnorePosition(model.content) === incomingContent;
  if (!matchesIncoming(before)) return null;

  const spliceStart = rawOffset(start + target.start);
  const spliceEnd = rawOffset(start + target.start + edit.removed);
  const body =
    currentText.slice(offset, spliceStart) + edit.inserted + currentText.slice(spliceEnd);
  if (parsedBodyOf(currentText.slice(0, offset) + body) !== body) return null;
  const after = parsed(() => parseEditor(body));
  if (!after || !matchesIncoming(after)) return null;
  return { spliceStart, spliceEnd, newSlice: edit.inserted };
}

export function computePublicationLeafSplices(
  rawBody: string,
  baselineBody: string,
  fragmentBody: string,
  mdManager: MarkdownManager,
): { readonly body: string; readonly splices: readonly MapDrivenSplice[] } | null {
  const projection = projectToLf(rawBody);
  const { source, hadBom } = splitDocumentHeadBom(projection.text);
  const current = mdManager.parseToEditorMdast(source);
  const baseline = mdManager.parseToEditorMdast(baselineBody);
  const fragment = mdManager.parseToEditorMdast(fragmentBody);
  const splices: MapDrivenSplice[] = [];
  const shell = (node: Nodes) =>
    JSON.stringify(node, (key, value) =>
      key === 'position' || key === 'data' || key === 'children' ? undefined : value,
    );
  const content = (tree: Nodes) =>
    JSON.stringify(tree, (key, value) =>
      key === 'position' || key === 'data' ? undefined : value,
    );
  const addInlineEdits = (start: number, before: string, after: string) => {
    const changes = diffChars(before, after, {
      maxEditLength: Math.ceil(1_000_000 / Math.max(1, before.length + after.length)),
    });
    if (!changes) return false;
    let offset = start + Number(hadBom);
    for (const change of changes) {
      if (change.added || change.removed) {
        splices.push({
          spliceStart: projection.toRawOffset(offset),
          spliceEnd: projection.toRawOffset(offset + (change.removed ? change.value.length : 0)),
          newSlice: change.added ? change.value : '',
        });
      }
      if (!change.added) offset += change.value.length;
    }
    return true;
  };
  const visit = (old: Nodes, live: Nodes, edited: Nodes): boolean => {
    if (old.type === 'text' && live.type === 'text' && edited.type === 'text') {
      if (edited.value === old.value || edited.value === live.value) return true;
      const start = live.position?.start.offset;
      const end = live.position?.end.offset;
      if (
        live.value !== old.value ||
        start === undefined ||
        end === undefined ||
        source.slice(start, end) !== live.value ||
        /[\r\n]/.test(live.value) ||
        /[\r\n]/.test(edited.value)
      )
        return false;
      if (!addInlineEdits(start, live.value, edited.value)) return false;
      live.value = edited.value;
      return true;
    }
    if (
      old.type === 'paragraph' &&
      live.type === 'paragraph' &&
      edited.type === 'paragraph' &&
      (old.children.length !== edited.children.length ||
        old.children.some((child, i) => child.type !== edited.children[i]?.type)) &&
      content(old) === content(live)
    ) {
      const start = live.position?.start.offset;
      const end = live.position?.end.offset;
      const from = edited.position?.start.offset;
      const to = edited.position?.end.offset;
      if (start === undefined || end === undefined || from === undefined || to === undefined)
        return false;
      const before = source.slice(start, end);
      const after = fragmentBody.slice(from, to);
      if (/[\r\n]/.test(before) || /[\r\n]/.test(after) || !addInlineEdits(start, before, after))
        return false;
      live.children = edited.children;
      return true;
    }
    const oldShell = shell(old);
    if (oldShell !== shell(edited) || oldShell !== shell(live)) return false;
    if ('children' in old && 'children' in live && 'children' in edited) {
      const liveChildren: readonly Nodes[] = live.children;
      const editedChildren: readonly Nodes[] = edited.children;
      return (
        old.children.length === liveChildren.length &&
        old.children.length === editedChildren.length &&
        old.children.every((child, index) =>
          visit(child, liveChildren[index], editedChildren[index]),
        )
      );
    }
    return !('children' in old || 'children' in live || 'children' in edited);
  };

  if (!visit(baseline, current, fragment)) return null;
  const parts: string[] = [];
  let offset = 0;
  for (const splice of splices) {
    if (splice.spliceStart < offset) return null;
    parts.push(rawBody.slice(offset, splice.spliceStart), splice.newSlice);
    offset = splice.spliceEnd;
  }
  parts.push(rawBody.slice(offset));
  const body = parts.join('');
  return content(mdManager.parseToEditorMdast(body)) === content(current)
    ? { body, splices }
    : null;
}

export interface SerializedEditorBody {
  readonly json: JSONContent;
  readonly body: string;
  readonly opts: SerializeCallOptions | undefined;
}

export function serializeEditorBody(
  mdManager: MarkdownManager,
  json: JSONContent,
  opts?: SerializeCallOptions,
): SerializedEditorBody {
  return { json, body: mdManager.serialize(json, opts), opts };
}

function reusableBodyFrom(
  serializedNewPm: SerializedEditorBody | undefined,
  newPmJson: JSONContent,
): string | undefined {
  if (serializedNewPm === undefined) return undefined;
  if (serializedNewPm.json !== newPmJson) return undefined;
  if (serializedNewPm.opts?.skipFreshnessDerive === true) return undefined;
  return serializedNewPm.body;
}

type IncrementalReparseOutcome = 'incremental' | 'rejected';

interface IncrementalReparseOptions {
  readonly accept: (splice: MapDrivenSplice) => boolean;
  readonly onOutcome?: (outcome: IncrementalReparseOutcome) => void;
}

export interface MapDrivenSpliceOptions {
  readonly editorHolds?: (body: string) => boolean;
  readonly onFallback?: (reason: 'parse-error' | 'missing-position', err?: unknown) => void;
  readonly onMemoHit?: () => void;
  readonly onMemoSkip?: (reason: MapDrivenSpliceMemoSkipReason, err?: unknown) => void;
  readonly memo?: EditorMdastMemo;
  readonly serializedNewPm?: SerializedEditorBody;
  readonly reparse?: IncrementalReparseOptions;
  readonly lineEnding?: LineEnding;
}

export interface ParsedEditorBody {
  readonly body: string;
  readonly children: readonly RootContent[];
}

export interface EditorMdastMemo {
  entry: ParsedEditorBody | null;
  serialized?: ParsedEditorBody | null;
  contextLayers?: ReadonlyArray<{ readonly body: string; readonly layers: ParserContextLayers }>;
}

export function createEditorMdastMemo(): EditorMdastMemo {
  return { entry: null, serialized: null };
}

interface ReparseTally {
  used: boolean;
}

function editorMdastChildren(
  mdManager: MarkdownManager,
  body: string,
  memo: EditorMdastMemo | undefined,
  onHit?: () => void,
  tally?: ReparseTally,
): readonly RootContent[] {
  if (memo?.entry?.body === body) {
    onHit?.();
    return memo.entry.children;
  }
  if (tally !== undefined && memo?.serialized?.body === body) {
    onHit?.();
    return memo.serialized.children;
  }
  const reparsed =
    tally !== undefined && memo !== undefined ? reparseFromMemo(mdManager, memo, body) : null;
  if (reparsed !== null && tally !== undefined) tally.used = true;
  const children = reparsed ?? parseDetachedEditorMdast(mdManager, body);
  if (memo !== undefined) memo.entry = { body, children };
  return children;
}

export function computeMapDrivenBodySplice(
  rawOldBody: string,
  newPmJson: JSONContent,
  mdManager: MarkdownManager,
  options: MapDrivenSpliceOptions = {},
): MapDrivenSplice | null {
  const { memo, reparse } = options;
  if (memo === undefined || reparse === undefined) {
    return computeRawSplice(rawOldBody, newPmJson, mdManager, options);
  }
  const tally: ReparseTally = { used: false };
  const splice = computeRawSplice(rawOldBody, newPmJson, mdManager, options, tally);
  if (!tally.used) return splice;
  if (splice !== null && reparse.accept(splice)) {
    reparse.onOutcome?.('incremental');
    return splice;
  }
  reparse.onOutcome?.('rejected');
  memo.entry = null;
  memo.serialized = null;
  return computeRawSplice(rawOldBody, newPmJson, mdManager, options);
}

function computeRawSplice(
  rawOldBody: string,
  newPmJson: JSONContent,
  mdManager: MarkdownManager,
  options: MapDrivenSpliceOptions,
  tally?: ReparseTally,
): MapDrivenSplice | null {
  const projection = projectToLf(rawOldBody);
  const splice = computeLfBodySplice(projection.text, newPmJson, mdManager, options, tally);
  if (splice === null) return null;
  return toRawSplice(splice, projection, options.lineEnding ?? projection.lineEnding);
}

function toRawSplice(
  splice: MapDrivenSplice,
  projection: LfProjection,
  lineEnding: LineEnding,
): MapDrivenSplice {
  return {
    ...splice,
    spliceStart: projection.toRawOffset(splice.spliceStart),
    spliceEnd: projection.toRawOffset(splice.spliceEnd),
    newSlice: spellLineEndings(splice.newSlice, lineEnding),
  };
}

function computeLfBodySplice(
  oldBody: string,
  newPmJson: JSONContent,
  mdManager: MarkdownManager,
  options: MapDrivenSpliceOptions,
  tally?: ReparseTally,
): MapDrivenSplice | null {
  const { onFallback, onMemoHit, onMemoSkip, memo, serializedNewPm } = options;
  let oldChildren: readonly RootContent[];
  let newBody: string;
  let newChildren: readonly RootContent[];
  try {
    oldChildren = editorMdastChildren(mdManager, oldBody, memo, onMemoHit, tally);
    newBody = reusableBodyFrom(serializedNewPm, newPmJson) ?? mdManager.serialize(newPmJson);
    newChildren = editorMdastChildren(mdManager, newBody, memo, undefined, tally);
  } catch (err) {
    onFallback?.('parse-error', err);
    return null;
  }
  if (memo !== undefined && options.reparse !== undefined) {
    memo.serialized = { body: newBody, children: newChildren };
  }

  if (!allBlocksCarryPositions(oldChildren) || !allBlocksCarryPositions(newChildren)) {
    onFallback?.('missing-position');
    return null;
  }

  let walked: ChildrenSplice;
  try {
    walked = computeChildrenSplice(
      oldChildren,
      newChildren,
      {
        start: oldChildren.length > 0 ? blockStartOffset(oldChildren[0]) : 0,
        end: oldBody.length,
      },
      {
        start: newChildren.length > 0 ? blockStartOffset(newChildren[0]) : 0,
        end: newBody.length,
      },
      newBody,
    );
  } catch (err) {
    onFallback?.('missing-position', err);
    return null;
  }

  if (options.editorHolds && !walked.narrowed) {
    try {
      const splice = spellingKeptSplice(
        { body: oldBody, children: oldChildren },
        { body: newBody, children: newChildren },
        walked,
        (oldBlock, newBlock) =>
          structurallyEqual(oldBlock, newBlock) ||
          (plainTextOf(oldBlock) === plainTextOf(newBlock) &&
            mdManager.serialize(mdManager.parse(sliceOf(oldBody, oldBlock))) ===
              mdManager.serialize(mdManager.parse(sliceOf(newBody, newBlock)))),
        options.editorHolds,
      );
      if (splice) walked = { narrowed: true, splice };
    } catch (err) {
      onFallback?.('parse-error', err);
    }
  }
  if (memo !== undefined) {
    try {
      memoizeSplicedBody(memo, { oldBody, oldChildren, newBody, newChildren, walked }, onMemoSkip);
    } catch (err) {
      onMemoSkip?.('compose-failed', err);
    }
  }
  return walked.splice;
}

function plainTextOf(node: Nodes): string {
  if ('value' in node) return node.value;
  if (!('children' in node)) return '';
  let text = '';
  for (const child of node.children) text += plainTextOf(child);
  return text;
}

function sliceOf(body: string, block: RootContent): string {
  return body.slice(blockStartOffset(block), blockEndOffset(block));
}

function spellingKeptSplice(
  old: ParsedEditorBody,
  next: ParsedEditorBody,
  walked: { readonly prefixLen: number; readonly suffixLen: number },
  sameBlock: (oldBlock: RootContent, newBlock: RootContent) => boolean,
  editorHolds: (body: string) => boolean,
): MapDrivenSplice | null {
  let prefixLen = 0;
  while (
    prefixLen < old.children.length &&
    prefixLen < next.children.length &&
    sameBlock(old.children[prefixLen], next.children[prefixLen])
  ) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < old.children.length - prefixLen &&
    suffixLen < next.children.length - prefixLen &&
    sameBlock(
      old.children[old.children.length - 1 - suffixLen],
      next.children[next.children.length - 1 - suffixLen],
    )
  ) {
    suffixLen++;
  }
  if (prefixLen === walked.prefixLen && suffixLen === walked.suffixLen) return null;
  const oldEnd = old.children.length - suffixLen;
  const newEnd = next.children.length - suffixLen;
  const blockBounded = prefixLen < oldEnd && prefixLen < newEnd;
  const oldRegion = changedRegion(old.children, prefixLen, oldEnd, blockBounded);
  const newRegion = changedRegion(next.children, prefixLen, newEnd, blockBounded);
  if (oldRegion === null || newRegion === null) return null;
  const newSlice = next.body.slice(newRegion.start, newRegion.end);
  if (!editorHolds(old.body.slice(0, oldRegion.start) + newSlice + old.body.slice(oldRegion.end))) {
    return null;
  }
  return {
    spliceStart: oldRegion.start,
    spliceEnd: oldRegion.end,
    newSlice: copyDetachedFromSource(newSlice),
    keepsOtherBlockSpelling: true,
  };
}

function changedRegion(
  children: readonly RootContent[],
  from: number,
  to: number,
  blockBounded: boolean,
): ByteRegion | null {
  if (blockBounded) {
    return { start: blockStartOffset(children[from]), end: blockEndOffset(children[to - 1]) };
  }
  if (from > 0) {
    const start = blockEndOffset(children[from - 1]);
    return { start, end: to > from ? blockEndOffset(children[to - 1]) : start };
  }
  if (to < children.length) {
    return { start: blockStartOffset(children[0]), end: blockStartOffset(children[to]) };
  }
  return null;
}

interface ByteRegion {
  readonly start: number;
  readonly end: number;
}

type ChildrenSplice =
  | { readonly narrowed: true; readonly splice: MapDrivenSplice }
  | {
      readonly narrowed: false;
      readonly splice: MapDrivenSplice;
      readonly prefixLen: number;
      readonly suffixLen: number;
      readonly newSliceStart: number;
    };

const NARROWABLE_CONTAINER_TYPES = new Set(['blockquote', 'list', 'listItem']);

function computeChildrenSplice(
  oldChildren: readonly RootContent[],
  newChildren: readonly RootContent[],
  oldRegion: ByteRegion,
  newRegion: ByteRegion,
  newBody: string,
): ChildrenSplice {
  let prefixLen = 0;
  while (
    prefixLen < oldChildren.length &&
    prefixLen < newChildren.length &&
    structurallyEqual(oldChildren[prefixLen], newChildren[prefixLen])
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldChildren.length - prefixLen &&
    suffixLen < newChildren.length - prefixLen &&
    structurallyEqual(
      oldChildren[oldChildren.length - 1 - suffixLen],
      newChildren[newChildren.length - 1 - suffixLen],
    )
  ) {
    suffixLen++;
  }

  if (
    oldChildren.length - prefixLen - suffixLen === 1 &&
    newChildren.length - prefixLen - suffixLen === 1
  ) {
    const oldChanged = oldChildren[prefixLen];
    const newChanged = newChildren[prefixLen];
    const narrowed = tryNarrowIntoContainer(oldChanged, newChanged, newBody);
    if (narrowed) return { narrowed: true, splice: narrowed.splice };
  }

  const spliceStart = prefixLen > 0 ? blockEndOffset(oldChildren[prefixLen - 1]) : oldRegion.start;
  const spliceEnd =
    suffixLen > 0 ? blockStartOffset(oldChildren[oldChildren.length - suffixLen]) : oldRegion.end;

  const newSliceStart =
    prefixLen > 0 ? blockEndOffset(newChildren[prefixLen - 1]) : newRegion.start;
  const newSliceEnd =
    suffixLen > 0 ? blockStartOffset(newChildren[newChildren.length - suffixLen]) : newRegion.end;

  return {
    splice: {
      spliceStart,
      spliceEnd,
      newSlice: copyDetachedFromSource(newBody.slice(newSliceStart, newSliceEnd)),
    },
    prefixLen,
    suffixLen,
    newSliceStart,
    narrowed: false,
  };
}

function tryNarrowIntoContainer(
  oldNode: RootContent,
  newNode: RootContent,
  newBody: string,
): ChildrenSplice | null {
  if (oldNode.type !== newNode.type || !NARROWABLE_CONTAINER_TYPES.has(oldNode.type)) return null;
  if (!('children' in oldNode) || !('children' in newNode)) return null;
  const oldKids = oldNode.children as readonly RootContent[];
  const newKids = newNode.children as readonly RootContent[];
  if (oldKids.length === 0 || newKids.length === 0) return null;
  if (!allBlocksCarryPositions(oldKids) || !allBlocksCarryPositions(newKids)) return null;
  if (
    stringifyIgnorePosition({ ...oldNode, children: [] }) !==
    stringifyIgnorePosition({ ...newNode, children: [] })
  ) {
    return null;
  }
  return computeChildrenSplice(
    oldKids,
    newKids,
    { start: blockStartOffset(oldNode), end: blockEndOffset(oldNode) },
    { start: blockStartOffset(newNode), end: blockEndOffset(newNode) },
    newBody,
  );
}

interface SplicedBodyInputs {
  readonly oldBody: string;
  readonly oldChildren: readonly RootContent[];
  readonly newBody: string;
  readonly newChildren: readonly RootContent[];
  readonly walked: ChildrenSplice;
}

function memoizeSplicedBody(
  memo: EditorMdastMemo,
  inputs: SplicedBodyInputs,
  onSkip: ((reason: MapDrivenSpliceMemoSkipReason, err?: unknown) => void) | undefined,
): void {
  const { oldBody, oldChildren, newBody, newChildren, walked } = inputs;
  if (walked.narrowed) {
    onSkip?.('narrowed');
    return;
  }
  if (oldChildren.length === 0 || newChildren.length === 0) {
    onSkip?.('empty-children');
    return;
  }

  const { splice, prefixLen, suffixLen, newSliceStart } = walked;
  const applied =
    oldBody.slice(0, splice.spliceStart) + splice.newSlice + oldBody.slice(splice.spliceEnd);
  if (applied === newBody) {
    onSkip?.('entry-already-current');
    return;
  }

  const mid = cloneShifted(
    newChildren.slice(prefixLen, newChildren.length - suffixLen),
    splice.spliceStart - newSliceStart,
    countNewlines(oldBody, 0, splice.spliceStart) - countNewlines(newBody, 0, newSliceStart),
  );
  if (mid === null) {
    onSkip?.('position-not-numeric');
    return;
  }

  const tail = cloneShifted(
    oldChildren.slice(oldChildren.length - suffixLen),
    applied.length - oldBody.length,
    countNewlines(splice.newSlice, 0, splice.newSlice.length) -
      countNewlines(oldBody, splice.spliceStart, splice.spliceEnd),
  );
  if (tail === null) {
    onSkip?.('position-not-numeric');
    return;
  }

  const composed = [...oldChildren.slice(0, prefixLen), ...mid, ...tail];
  const share =
    memo.serialized?.children === newChildren && isDeepStrictEqual(composed, newChildren);
  memo.entry = { body: applied, children: share ? newChildren : composed };
}

const shiftedOrigins = new WeakMap<RootContent, symbol>();

function shiftedOrigin(source: RootContent): symbol {
  const existing = shiftedOrigins.get(source);
  if (existing !== undefined) return existing;
  const origin = Symbol();
  shiftedOrigins.set(source, origin);
  return origin;
}

const UNSHIFTABLE = Symbol('unshiftable');

function copyShifted(value: unknown, byteDelta: number, lineDelta: number): unknown {
  if (Array.isArray(value)) {
    const copy: unknown[] = new Array(value.length);
    for (let index = 0; index < value.length; index++) {
      const entry = copyShifted(value[index], byteDelta, lineDelta);
      if (entry === UNSHIFTABLE) return UNSHIFTABLE;
      copy[index] = entry;
    }
    return copy;
  }
  if (typeof value === 'function' || typeof value === 'symbol') return structuredClone(value);
  if (value === null || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const copied =
      key === 'position'
        ? shiftedPosition(entry, byteDelta, lineDelta)
        : copyShifted(entry, byteDelta, lineDelta);
    if (copied === UNSHIFTABLE) return UNSHIFTABLE;
    copy[key] = copied;
  }
  return copy;
}

function shiftedPosition(position: unknown, byteDelta: number, lineDelta: number): unknown {
  if (position === null || typeof position !== 'object') return position;
  const copy: Record<string, unknown> = { ...position };
  for (const edge of ['start', 'end'] as const) {
    const point = copy[edge] as { offset?: unknown; line?: unknown } | undefined;
    if (point === undefined) continue;
    if (typeof point.offset !== 'number' || typeof point.line !== 'number') return UNSHIFTABLE;
    copy[edge] = { ...point, offset: point.offset + byteDelta, line: point.line + lineDelta };
  }
  return copy;
}

function cloneShifted(
  nodes: readonly RootContent[],
  byteDelta: number,
  lineDelta: number,
): RootContent[] | null {
  const cloned = copyShifted(nodes, byteDelta, lineDelta);
  if (cloned === UNSHIFTABLE) return null;
  const shifted = cloned as RootContent[];
  shifted.forEach((node, index) => {
    const source = nodes[index];
    if (source !== undefined) shiftedOrigins.set(node, shiftedOrigin(source));
  });
  return shifted;
}

const DOCUMENT_SCOPED_SYNTAX = /\]:/;

const PAIRED_SYNTAX = /%%|[{}]|<(?=[A-Za-z!/?>]|$)/;

const PROTECTED_SYNTAX = /[<{}]/;

type ContextLayersOf = (text: string) => ParserContextLayers;

interface ReparseWindow {
  readonly start: number;
  readonly end: number;
  readonly previousEnd: number;
}

function contextLayerAgreesOutsideWindow(
  previous: { readonly text: string; readonly layer: string },
  current: { readonly text: string; readonly layer: string },
  windowLayer: string,
  window: ReparseWindow,
): boolean {
  return (
    previous.layer.length === previous.text.length &&
    current.layer.length === current.text.length &&
    previous.layer.slice(0, window.start) === current.layer.slice(0, window.start) &&
    previous.layer.slice(window.previousEnd) === current.layer.slice(window.end) &&
    windowLayer === current.layer.slice(window.start, window.end)
  );
}

function parserContextAgreesOutsideWindow(
  mdManager: MarkdownManager,
  layersOf: ContextLayersOf,
  previous: string,
  body: string,
  window: ReparseWindow,
): boolean {
  const [previousTokens, previousMask] = layersOf(previous);
  const [tokens, mask] = layersOf(body);
  const [windowTokens, windowMask] = mdManager.parserContextLayers(
    body.slice(window.start, window.end),
  );
  return (
    contextLayerAgreesOutsideWindow(
      { text: previous, layer: previousTokens },
      { text: body, layer: tokens },
      windowTokens,
      window,
    ) &&
    contextLayerAgreesOutsideWindow(
      { text: previous, layer: previousMask },
      { text: body, layer: mask },
      windowMask,
      window,
    )
  );
}

function commonEdges(a: string, b: string): { readonly prefix: number; readonly suffix: number } {
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix++;
  }
  return { prefix, suffix };
}

function memoizedContextLayers(
  mdManager: MarkdownManager,
  memo: EditorMdastMemo,
  text: string,
): ParserContextLayers {
  const cached = memo.contextLayers?.find((entry) => entry.body === text);
  if (cached !== undefined) return cached.layers;
  const layers = mdManager.parserContextLayers(text);
  memo.contextLayers = [{ body: text, layers }, ...(memo.contextLayers ?? [])].slice(0, 2);
  return layers;
}

function reparseFromMemo(
  mdManager: MarkdownManager,
  memo: EditorMdastMemo,
  body: string,
): readonly RootContent[] | null {
  let best: { base: ParsedEditorBody; prefix: number; suffix: number } | null = null;
  for (const base of [memo.serialized, memo.entry]) {
    if (!base || base.body === best?.base.body) continue;
    const edges = commonEdges(base.body, body);
    if (best === null || edges.prefix + edges.suffix > best.prefix + best.suffix) {
      best = { base, ...edges };
    }
  }
  if (best === null) return null;
  try {
    return reparseEditorMdast(mdManager, best.base, body, best, (text) =>
      memoizedContextLayers(mdManager, memo, text),
    );
  } catch {
    return null;
  }
}

function isBlankRunParagraph(node: RootContent): boolean {
  return (
    node.type === 'paragraph' &&
    node.children.length === 0 &&
    node.position?.start.offset === node.position?.end.offset
  );
}

function lineStartBefore(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

const WHITESPACE_LINE = /^[ \t]*$/;

function followsBlankLine(text: string, node: RootContent | undefined): boolean {
  if (node === undefined) return true;
  const lineStart = lineStartBefore(text, blockStartOffset(node));
  if (lineStart === 0) return true;
  return WHITESPACE_LINE.test(text.slice(lineStartBefore(text, lineStart - 1), lineStart - 1));
}

function precedesBlankLine(text: string, node: RootContent | undefined): boolean {
  if (node === undefined) return true;
  const lineEnd = text.indexOf('\n', blockEndOffset(node));
  if (lineEnd === -1) return true;
  if (!WHITESPACE_LINE.test(text.slice(blockEndOffset(node), lineEnd))) return false;
  const nextEnd = text.indexOf('\n', lineEnd + 1);
  return WHITESPACE_LINE.test(text.slice(lineEnd + 1, nextEnd === -1 ? text.length : nextEnd));
}

export function reparseEditorMdast(
  mdManager: MarkdownManager,
  base: ParsedEditorBody,
  body: string,
  edges: { readonly prefix: number; readonly suffix: number } = commonEdges(base.body, body),
  layersOf: ContextLayersOf = (text) => mdManager.parserContextLayers(text),
): readonly RootContent[] | null {
  const previous = base.body;
  const children = base.children;
  if (children.length === 0 || !allNodesCarryPositions(children)) return null;
  if (splitDocumentHeadBom(previous).hadBom || splitDocumentHeadBom(body).hadBom) return null;
  if (DOCUMENT_SCOPED_SYNTAX.test(previous) || DOCUMENT_SCOPED_SYNTAX.test(body)) return null;
  const { prefix, suffix } = edges;
  const changedEnd = previous.length - suffix;
  const byteDelta = body.length - previous.length;

  const blocks: number[] = [];
  children.forEach((node, index) => {
    if (!isBlankRunParagraph(node)) blocks.push(index);
  });
  const blockAt = (slot: number): RootContent | undefined => {
    const index = blocks[slot];
    return index === undefined ? undefined : children[index];
  };
  let leadSlot = -1;
  let anchorSlot = blocks.length;
  for (let slot = 0; slot < blocks.length; slot++) {
    const node = blockAt(slot);
    if (node === undefined) return null;
    if (blockEndOffset(node) < prefix) {
      leadSlot = slot;
    } else if (blockStartOffset(node) > changedEnd) {
      anchorSlot = slot;
      break;
    }
  }
  while (leadSlot >= 0 && !followsBlankLine(previous, blockAt(leadSlot))) leadSlot--;
  while (anchorSlot < blocks.length && !precedesBlankLine(previous, blockAt(anchorSlot)))
    anchorSlot++;

  const lead = blockAt(leadSlot);
  const anchor = blockAt(anchorSlot);
  const leadIndex = blocks[leadSlot] ?? 0;
  const anchorIndex = blocks[anchorSlot] ?? children.length;
  const windowStart = lead === undefined ? 0 : lineStartBefore(previous, blockStartOffset(lead));
  const windowEnd = anchor === undefined ? body.length : blockEndOffset(anchor) + byteDelta;
  if (windowStart > prefix || windowEnd < windowStart) return null;
  const previousWindowEnd = windowEnd - byteDelta;
  const pairedFrom = lead === undefined ? windowStart : blockEndOffset(lead);
  const pairedTo = anchor === undefined ? previous.length : blockStartOffset(anchor);
  if (
    PAIRED_SYNTAX.test(previous.slice(pairedFrom, pairedTo)) ||
    PAIRED_SYNTAX.test(body.slice(pairedFrom, pairedTo + byteDelta))
  ) {
    return null;
  }
  const leadIsPaired =
    lead !== undefined && PAIRED_SYNTAX.test(previous.slice(windowStart, blockEndOffset(lead)));
  if (
    (PROTECTED_SYNTAX.test(previous) || PROTECTED_SYNTAX.test(body)) &&
    !parserContextAgreesOutsideWindow(mdManager, layersOf, previous, body, {
      start: windowStart,
      end: windowEnd,
      previousEnd: previousWindowEnd,
    })
  ) {
    return null;
  }

  const parsed = parseDetachedEditorMdast(mdManager, body.slice(windowStart, windowEnd));
  if (!shiftPositions(parsed, windowStart, countNewlines(body, 0, windowStart))) return null;
  if (!allNodesCarryPositions(parsed)) return null;
  if (lead !== undefined) {
    const reparsedLead = parsed.find((node) => !isBlankRunParagraph(node));
    if (reparsedLead === undefined || blockStartOffset(reparsedLead) !== blockStartOffset(lead)) {
      return null;
    }
    if (
      leadIsPaired &&
      (blockEndOffset(reparsedLead) !== blockEndOffset(lead) ||
        !structurallyEqual(reparsedLead, lead))
    ) {
      return null;
    }
  }

  const lineDelta =
    countNewlines(body, prefix, changedEnd + byteDelta) -
    countNewlines(previous, prefix, changedEnd);
  let tail: RootContent[] = [];
  if (anchor !== undefined) {
    const reparsedAnchor = parsed.at(-1);
    if (
      reparsedAnchor === undefined ||
      blockStartOffset(reparsedAnchor) !== blockStartOffset(anchor) + byteDelta ||
      blockEndOffset(reparsedAnchor) !== blockEndOffset(anchor) + byteDelta ||
      reparsedAnchor.position?.start.line !== (anchor.position?.start.line ?? 0) + lineDelta ||
      !structurallyEqual(reparsedAnchor, anchor)
    ) {
      return null;
    }
    const shifted = cloneShifted(children.slice(anchorIndex + 1), byteDelta, lineDelta);
    if (shifted === null) return null;
    tail = shifted;
  }
  return [...children.slice(0, lead === undefined ? 0 : leadIndex), ...parsed, ...tail];
}

function parseDetachedEditorMdast(mdManager: MarkdownManager, text: string): RootContent[] {
  const children = [...mdManager.parseToEditorMdast(text).children];
  const headWidth = text.length - splitDocumentHeadBom(text).source.length;
  if (headWidth > 0) shiftPositions(children, headWidth, 0);
  detachStrings(children);
  return children;
}

function detachStrings(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const entry = record[key];
    if (typeof entry === 'string') {
      record[key] = copyDetachedFromSource(entry);
    } else {
      detachStrings(entry);
    }
  }
}

function allNodesCarryPositions(children: readonly RootContent[]): boolean {
  for (const child of children) {
    const start = child.position?.start;
    const end = child.position?.end;
    if (
      typeof start?.offset !== 'number' ||
      typeof end?.offset !== 'number' ||
      typeof start.line !== 'number' ||
      typeof end.line !== 'number'
    ) {
      return false;
    }
  }
  return true;
}

function shiftPositions(value: unknown, byteDelta: number, lineDelta: number): boolean {
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!shiftPositions(entry, byteDelta, lineDelta)) return false;
    }
    return true;
  }
  if (value === null || typeof value !== 'object') return true;
  const node = value as Record<string, unknown>;
  const position = node.position as
    | { start?: { offset?: number; line?: number }; end?: { offset?: number; line?: number } }
    | undefined;
  if (position !== undefined) {
    for (const point of [position.start, position.end]) {
      if (point === undefined) continue;
      if (typeof point.offset !== 'number' || typeof point.line !== 'number') return false;
      point.offset += byteDelta;
      point.line += lineDelta;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'position') continue;
    if (!shiftPositions(node[key], byteDelta, lineDelta)) return false;
  }
  return true;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let index = from; index < to; index++) {
    if (text.charCodeAt(index) === 10) count++;
  }
  return count;
}

function allBlocksCarryPositions(children: readonly RootContent[]): boolean {
  for (const child of children) {
    const start = child.position?.start?.offset;
    const end = child.position?.end?.offset;
    if (typeof start !== 'number' || typeof end !== 'number') return false;
  }
  return true;
}

function blockStartOffset(node: RootContent): number {
  const offset = node.position?.start?.offset;
  if (typeof offset !== 'number') {
    throw new Error('mdast node missing position.start.offset');
  }
  return offset;
}

function blockEndOffset(node: RootContent): number {
  const offset = node.position?.end?.offset;
  if (typeof offset !== 'number') {
    throw new Error('mdast node missing position.end.offset');
  }
  return offset;
}

function structurallyEqual(a: RootContent, b: RootContent): boolean {
  if (a === b) return true;
  const origin = shiftedOrigins.get(a);
  if (origin !== undefined && origin === shiftedOrigins.get(b)) return true;
  return stringifyIgnorePosition(a) === stringifyIgnorePosition(b);
}

function stringifyIgnorePosition(node: unknown): string {
  return JSON.stringify(node, (key, value) => (key === 'position' ? undefined : value));
}

const isFilled = (node: { type?: string; children?: unknown[]; content?: unknown[] }) =>
  node.type !== 'paragraph' || (node.children ?? node.content ?? []).length > 0;

function matchFilledBlocks(
  blocks: readonly RootContent[],
  editorBlocks: readonly JSONContent[],
): number[] | null {
  const filled = editorBlocks.flatMap((node, index) => (isFilled(node) ? [index] : []));
  let next = 0;
  const editorBlockOf = blocks.map((node) => (isFilled(node) ? (filled[next++] ?? -1) : -1));
  return next === filled.length ? editorBlockOf : null;
}

function inlineTextLength(node: PhrasingContent): number {
  return node.type === 'mdxJsxTextElement' ? 0 : plainTextOf(node).length;
}

function locateTextEdit(
  inline: readonly JSONContent[],
  edit: { child: number; start: number; inserted: string },
): { child: number; start: number; textOffset: number } | null {
  let yChild = -1;
  let cursor = 0;
  let textOffset = 0;
  for (const [child, node] of inline.entries()) {
    const joinsRun = node.type === 'text' && inline[child - 1]?.type === 'text';
    if (!joinsRun) {
      yChild += 1;
      cursor = 0;
    }
    if (node.type !== 'text') continue;
    const length = node.text?.length ?? 0;
    if (
      yChild === edit.child &&
      !node.marks?.length &&
      cursor <= edit.start &&
      edit.start + edit.inserted.length <= cursor + length
    )
      return { child, start: edit.start - cursor, textOffset };
    cursor += length;
    textOffset += length;
  }
  return null;
}
