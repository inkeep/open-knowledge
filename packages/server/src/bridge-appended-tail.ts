import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { maskNonRenderingContexts } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import type { JSONContent } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { mdManager, schema } from './md-manager.ts';
import { measuredInsertStateGrowthBound } from './storage/document-size.ts';

type ParseOptions = Parameters<typeof mdManager.parse>[1];
type FragmentChild = Y.XmlElement | Y.XmlText | Y.XmlHook;
type FragmentBlock = Y.XmlElement | Y.XmlText;

interface DerivedSource {
  readonly source: string;
  readonly tailDerivable: boolean;
}

const derivedSources = new WeakMap<Y.Doc, DerivedSource>();

const MAX_WINDOW_STARTS = 8;
const MAX_WINDOW_CHARS = 64 * 1024;
const DOCUMENT_WIDE_SYNTAX = [']:', '[^'];
const EARLIER_BLOCK_CLOSERS = ['</', '-->'];
const SYNTAX_REACHING_EARLIER_BLOCKS = [...DOCUMENT_WIDE_SYNTAX, ...EARLIER_BLOCK_CLOSERS];

export function rememberDerivedSource(liveDocument: Y.Doc, source: string, strict: boolean): void {
  derivedSources.set(liveDocument, {
    source,
    tailDerivable:
      strict &&
      !DOCUMENT_WIDE_SYNTAX.some((syntax) => source.includes(syntax)) &&
      endsOutsideNonRenderingContext(source),
  });
}

interface AppendedTail {
  readonly keptLength: number;
  readonly appended: string;
  readonly body: string;
  readonly keptBlocks: number;
  readonly blankParagraphs: number;
  readonly lastWindow: number;
}

function appendedTail(
  document: Y.Doc,
  liveDocument: Y.Doc,
  current: string,
  next: string,
): AppendedTail | undefined {
  const derived = derivedSources.get(liveDocument);
  if (derived === undefined || !derived.tailDerivable || derived.source !== current)
    return undefined;
  let keptLength = current.length;
  while (current[keptLength - 1] === '\n') keptLength -= 1;
  const kept = current.slice(0, keptLength);
  if (!next.startsWith(`${kept}\n\n`)) return undefined;
  const appended = next.slice(keptLength + 2);
  if (SYNTAX_REACHING_EARLIER_BLOCKS.some((syntax) => appended.includes(syntax))) return undefined;
  const { frontmatter, body } = stripFrontmatter(kept);
  if (stripFrontmatter(next).frontmatter !== frontmatter) return undefined;
  const fragment = document.getXmlFragment('default');
  const blankParagraphs = Math.max(current.length - keptLength - 1, 0);
  const keptBlocks = fragment.length - blankParagraphs;
  if (!fragment.slice(keptBlocks).every(isEmptyParagraph)) return undefined;
  const lastWindow = windowStart(body, body.length);
  if (lastWindow === undefined) return undefined;
  return { keptLength, appended, body, keptBlocks, blankParagraphs, lastWindow };
}

export function mayDeriveAppendedTail(liveDocument: Y.Doc, current: string, next: string): boolean {
  return appendedTail(liveDocument, liveDocument, current, next) !== undefined;
}

export function deriveAppendedTail(
  document: Y.Doc,
  liveDocument: Y.Doc,
  current: string,
  next: string,
  parseOptions: ParseOptions,
  admitGrowth?: (stateGrowth: number) => void,
): boolean {
  const tail = appendedTail(document, liveDocument, current, next);
  if (tail === undefined) return false;
  const { keptLength, appended, body, keptBlocks, blankParagraphs, lastWindow } = tail;
  const fragment = document.getXmlFragment('default');
  const shared = keptLength + Math.min(current.length - keptLength, 2);
  const admitInserted =
    admitGrowth &&
    ((inserted: readonly FragmentBlock[]) =>
      admitGrowth(
        measuredInsertStateGrowthBound({
          structs: measureInsertedBlocks(inserted),
          textBytes: documentSourceBytes(next.slice(shared)),
          deletedItems: current.length - shared + blankParagraphs,
        }),
      ));
  const blocks = appendedBlocks(
    fragment,
    keptBlocks,
    body,
    lastWindow,
    appended,
    parseOptions,
    admitInserted,
  );
  if (blocks === undefined) return false;
  const text = document.getText('source');
  if (shared < current.length) text.delete(shared, current.length - shared);
  text.insert(shared, next.slice(shared));
  if (blankParagraphs > 0) fragment.delete(keptBlocks, blankParagraphs);
  fragment.insert(keptBlocks, blocks);
  derivedSources.set(liveDocument, {
    source: next,
    tailDerivable: endsOutsideNonRenderingContext(appended),
  });
  return true;
}

function appendedBlocks(
  fragment: Y.XmlFragment,
  keptBlocks: number,
  body: string,
  lastWindow: number,
  appended: string,
  parseOptions: ParseOptions,
  admitInserted: ((inserted: readonly FragmentBlock[]) => void) | undefined,
): FragmentBlock[] | undefined {
  let blank: number | undefined = lastWindow;
  for (let starts = 0; starts < MAX_WINDOW_STARTS && blank !== undefined; starts += 1) {
    const blocks = blocksAfterWindow(
      fragment,
      keptBlocks,
      body.slice(blank + 2),
      appended,
      parseOptions,
      admitInserted,
    );
    if (blocks !== undefined) return blocks;
    blank = windowStart(body, blank);
  }
  return undefined;
}

function windowStart(body: string, before: number): number | undefined {
  const blank = body.lastIndexOf('\n\n', before - 1);
  return blank < 0 || body.length - blank > MAX_WINDOW_CHARS ? undefined : blank;
}

function endsOutsideNonRenderingContext(markdown: string): boolean {
  return maskNonRenderingContexts(`${markdown}\n\nx`).endsWith('x');
}

function isEmptyParagraph(block: FragmentChild): boolean {
  return block instanceof Y.XmlElement && block.nodeName === 'paragraph' && block.length === 0;
}

function blocksAfterWindow(
  fragment: Y.XmlFragment,
  keptBlocks: number,
  window: string,
  appended: string,
  parseOptions: ParseOptions,
  admitInserted: ((inserted: readonly FragmentBlock[]) => void) | undefined,
): FragmentBlock[] | undefined {
  const before = strictParse(window, parseOptions)?.content;
  if (before === undefined || before.length > keptBlocks) return undefined;
  const after = strictParse(`${window}\n\n${appended}`, parseOptions);
  if (after === undefined) return undefined;
  const scratch = new Y.Doc();
  try {
    const built = scratch.getXmlFragment('default');
    updateYFragment(scratch, built, schema.nodeFromJSON(after), {
      mapping: new Map(),
      isOMark: new Map(),
    });
    const builtBlocks = built.toArray();
    const liveBlocks = fragment.slice(keptBlocks - before.length, keptBlocks);
    if (!liveBlocks.every((block, index) => sameContent(block, builtBlocks[index])))
      return undefined;
    const appendedBlocks = builtBlocks.slice(before.length);
    if (!appendedBlocks.every((block) => block instanceof Y.XmlElement)) return undefined;
    admitInserted?.(appendedBlocks);
    return appendedBlocks.map((block) => block.clone());
  } finally {
    scratch.destroy();
  }
}

function measureInsertedBlocks(blocks: readonly FragmentBlock[]): Uint8Array {
  const measure = new Y.Doc();
  try {
    measure.getXmlFragment('default').insert(
      0,
      blocks.map((block) => block.clone()),
    );
    return Y.encodeStateAsUpdate(measure);
  } finally {
    measure.destroy();
  }
}

function strictParse(markdown: string, parseOptions: ParseOptions): JSONContent | undefined {
  try {
    return mdManager.parse(markdown, parseOptions);
  } catch {
    return undefined;
  }
}

function sameContent(left: FragmentChild, right: FragmentChild | undefined): boolean {
  if (left instanceof Y.XmlText)
    return right instanceof Y.XmlText && sameValue(left.toDelta(), right.toDelta());
  if (!(left instanceof Y.XmlElement) || !(right instanceof Y.XmlElement)) return false;
  if (left.nodeName !== right.nodeName || left.length !== right.length) return false;
  if (!sameValue(left.getAttributes(), right.getAttributes())) return false;
  const rightChildren = right.toArray();
  return left.toArray().every((child, index) => sameContent(child, rightChildren[index]));
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
    return false;
  if (left instanceof Y.AbstractType || right instanceof Y.AbstractType) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every(
      (key) => Object.hasOwn(rightRecord, key) && sameValue(leftRecord[key], rightRecord[key]),
    )
  );
}
