import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Node as PmNode } from '@tiptap/pm/model';
import {
  blockIndexForLine,
  blockRangeToPositions,
  canonicalBlockKind,
  comparableChildCount,
  computeSourceBlocks,
  lineStartOffsets,
  lineToOffset,
  offsetToLine,
  type SourceBlock,
} from './block-spans';

export type ResolveConfidence = 'exact' | 'same-type-ordinal' | 'ordinal' | 'clamped';

export const CONFIDENCE_ORDER = [
  'exact',
  'same-type-ordinal',
  'ordinal',
  'clamped',
] as const satisfies readonly ResolveConfidence[];

export interface BlockAnchor {
  space: 'source' | 'wysiwyg';
  blockIndex: number;
  kind: string;
  content?: string;
  contentFingerprint?: string;
  selectionInBlock?: number;
}

export interface ResolvedPosition {
  blockStart: number;
  blockEnd: number;
  point: number;
  confidence: ResolveConfidence;
}

export interface DocSnapshot {
  source: string;
  doc: PmNode;
}

export interface CaptureOptions {
  refine?: boolean;
}

export interface ModeSwitchPositionResolver {
  captureFromWysiwyg(doc: PmNode, pos: number, opts?: CaptureOptions): BlockAnchor | null;
  captureFromSource(source: string, fullOffset: number, opts?: CaptureOptions): BlockAnchor | null;
  resolveInSource(anchor: BlockAnchor, snapshot: DocSnapshot): ResolvedPosition | null;
  resolveInWysiwyg(anchor: BlockAnchor, snapshot: DocSnapshot): ResolvedPosition | null;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(value, hi));
}

function normalizeBlockContent(content: string): string {
  return content.replace(/\s+/g, ' ').trim();
}

function fingerprintBlockContent(content: string): string {
  const normalized = normalizeBlockContent(content);
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function contentMatches(anchor: BlockAnchor, target: string): boolean {
  if (anchor.contentFingerprint !== undefined) {
    return anchor.contentFingerprint === fingerprintBlockContent(target);
  }
  return (
    anchor.content !== undefined &&
    normalizeBlockContent(anchor.content) === normalizeBlockContent(target)
  );
}

function textOffsetFromPmPosition(node: PmNode, contentStart: number, pos: number): number | null {
  let textOffset = 0;
  let match: number | null = null;
  node.descendants((child, relativePos) => {
    if (!child.isText || match !== null) return;
    const text = child.text ?? '';
    const start = contentStart + relativePos;
    const end = start + text.length;
    if (pos >= start && pos <= end) match = textOffset + clamp(pos - start, 0, text.length);
    textOffset += text.length;
  });
  return match;
}

function pmPositionFromTextOffset(
  node: PmNode,
  contentStart: number,
  offset: number,
): number | null {
  let textOffset = 0;
  let match: number | null = null;
  node.descendants((child, relativePos) => {
    if (!child.isText || match !== null) return;
    const text = child.text ?? '';
    const next = textOffset + text.length;
    if (offset >= textOffset && offset <= next) {
      match = contentStart + relativePos + clamp(offset - textOffset, 0, text.length);
    }
    textOffset = next;
  });
  return match;
}

function textOffsetFromSourcePosition(block: SourceBlock, pos: number): number | null {
  for (const segment of block.textSegments) {
    if (pos >= segment.sourceStart && pos <= segment.sourceEnd) {
      return (
        segment.textStart + clamp(pos - segment.sourceStart, 0, segment.textEnd - segment.textStart)
      );
    }
  }
  return null;
}

function sourcePositionFromTextOffset(block: SourceBlock, offset: number): number | null {
  for (const segment of block.textSegments) {
    if (offset >= segment.textStart && offset <= segment.textEnd) {
      return (
        segment.sourceStart +
        clamp(offset - segment.textStart, 0, segment.sourceEnd - segment.sourceStart)
      );
    }
  }
  return null;
}

function gradeFor(
  anchor: BlockAnchor,
  target: { inRange: boolean; tripwireOk: boolean; kind: string; text: string },
): ResolveConfidence {
  if (!target.inRange) return 'clamped';
  if (!target.tripwireOk) return 'ordinal';
  if (contentMatches(anchor, target.text)) return 'exact';
  if (anchor.kind === target.kind) return 'same-type-ordinal';
  return 'ordinal';
}

interface ComparableBlock {
  kind: string;
  text: string;
}

function mergedListRun(
  wysiwyg: readonly ComparableBlock[],
  start: number,
  sourceList: ComparableBlock,
  nextSource: ComparableBlock | undefined,
): number {
  const merged = normalizeBlockContent(sourceList.text);
  let joined = '';
  for (let w = start; ; w++) {
    const block = wysiwyg[w];
    if (block?.kind !== 'list') return 1;
    joined += block.text;
    const normalized = normalizeBlockContent(joined);
    if (normalized === merged) return w + 1 - start + textlessListsFrom(wysiwyg, w + 1, nextSource);
    if (!merged.startsWith(normalized)) return 1;
  }
}

function textlessListsFrom(
  wysiwyg: readonly ComparableBlock[],
  start: number,
  nextSource: ComparableBlock | undefined,
): number {
  if (nextSource?.kind === 'list') return 0;
  let w = start;
  for (
    let block = wysiwyg[w];
    block?.kind === 'list' && normalizeBlockContent(block.text) === '';
    block = wysiwyg[w]
  ) {
    w++;
  }
  return w - start;
}

function alignWysiwygToSource(
  wysiwyg: readonly ComparableBlock[],
  source: readonly ComparableBlock[],
): number[] | null {
  const sourceIndexOf: number[] = [];
  let w = 0;
  for (const [s, sourceBlock] of source.entries()) {
    const block = wysiwyg[w];
    if (block === undefined || block.kind !== sourceBlock.kind) return null;
    const run = block.kind === 'list' ? mergedListRun(wysiwyg, w, sourceBlock, source[s + 1]) : 1;
    for (let k = 0; k < run; k++) sourceIndexOf[w++] = s;
  }
  return w === wysiwyg.length ? sourceIndexOf : null;
}

function wysiwygBlocks(doc: PmNode, count: number): ComparableBlock[] {
  return Array.from({ length: count }, (_, i) => {
    const child = doc.child(i);
    return { kind: canonicalBlockKind(child.type.name), text: child.textContent };
  });
}

interface SourceIndex {
  blocks: SourceBlock[];
  lineStarts: number[];
}

export function createApproxResolver(md: MarkdownManager): ModeSwitchPositionResolver {
  let indexedSource: string | null = null;
  let index: SourceIndex | null = null;

  function indexOf(source: string): SourceIndex {
    if (index !== null && indexedSource === source) return index;
    index = {
      blocks: computeSourceBlocks(source, md).blocks,
      lineStarts: lineStartOffsets(source),
    };
    indexedSource = source;
    return index;
  }

  return {
    captureFromWysiwyg(doc, pos, opts) {
      if (doc.childCount === 0) return null;
      const p = clamp(pos, 0, doc.content.size);
      let acc = 0;
      let blockIndex = doc.childCount - 1;
      let blockContentStart = 0;
      for (let i = 0; i < doc.childCount; i++) {
        const size = doc.child(i).nodeSize;
        if (p < acc + size) {
          blockIndex = i;
          blockContentStart = acc + 1;
          break;
        }
        acc += size;
        blockContentStart = acc + 1;
      }
      const node = doc.child(blockIndex);
      const anchor: BlockAnchor = {
        space: 'wysiwyg',
        blockIndex,
        kind: canonicalBlockKind(node.type.name),
        content: node.textContent,
      };
      if (opts?.refine) {
        const textOffset = textOffsetFromPmPosition(node, blockContentStart, p);
        if (textOffset !== null) anchor.selectionInBlock = textOffset;
      }
      return anchor;
    },

    captureFromSource(source, fullOffset, opts) {
      const { blocks, lineStarts: offsets } = indexOf(source);
      if (blocks.length === 0) return null;
      const offset = clamp(fullOffset, 0, source.length);
      const line = offsetToLine(offsets, offset);
      const blockIndex = blockIndexForLine(blocks, line);
      if (blockIndex === null) return null;
      const block = blocks[blockIndex];
      if (!block) return null;
      const anchor: BlockAnchor = {
        space: 'source',
        blockIndex,
        kind: block.kind,
        content: block.text,
      };
      if (opts?.refine) {
        const textOffset = textOffsetFromSourcePosition(block, offset);
        if (textOffset !== null) {
          anchor.selectionInBlock = textOffset;
        } else if (line < block.start) {
          anchor.selectionInBlock = 0;
        } else if (line > block.end) {
          anchor.selectionInBlock = block.text.length;
        }
      }
      return anchor;
    },

    resolveInSource(anchor, { source, doc }) {
      const { blocks, lineStarts: offsets } = indexOf(source);
      if (blocks.length === 0) return null;
      const count = comparableChildCount(doc);
      const tripwireOk = count === blocks.length;
      const matched =
        tripwireOk || anchor.space === 'source'
          ? undefined
          : alignWysiwygToSource(wysiwygBlocks(doc, count), blocks)?.[anchor.blockIndex];
      const inRange =
        matched !== undefined || (anchor.blockIndex >= 0 && anchor.blockIndex < blocks.length);
      const idx = matched ?? clamp(anchor.blockIndex, 0, blocks.length - 1);
      const block = blocks[idx];
      const blockStart = lineToOffset(offsets, block.start, source.length);
      const blockEnd = Math.min(lineToOffset(offsets, block.end + 1, source.length), source.length);
      const confidence = gradeFor(anchor, {
        inRange,
        tripwireOk,
        kind: block.kind,
        text: block.text,
      });
      let point = blockStart;
      if (confidence === 'exact' && anchor.selectionInBlock !== undefined) {
        point = sourcePositionFromTextOffset(block, anchor.selectionInBlock) ?? blockStart;
      }
      return { blockStart, blockEnd, point, confidence };
    },

    resolveInWysiwyg(anchor, { source, doc }) {
      const count = comparableChildCount(doc);
      if (count === 0) return null;
      const { blocks } = indexOf(source);
      const tripwireOk = count === blocks.length;
      const aligned =
        tripwireOk || anchor.space === 'wysiwyg'
          ? null
          : alignWysiwygToSource(wysiwygBlocks(doc, count), blocks);
      const firstAligned = aligned?.indexOf(anchor.blockIndex) ?? -1;
      const matched = firstAligned >= 0 ? firstAligned : undefined;
      const inRange =
        matched !== undefined || (anchor.blockIndex >= 0 && anchor.blockIndex < count);
      const idx = matched ?? clamp(anchor.blockIndex, 0, count - 1);
      const range = blockRangeToPositions(doc, idx, idx + 1);
      if (range === null) return null;
      const node = doc.child(idx);
      const confidence = gradeFor(anchor, {
        inRange,
        tripwireOk,
        kind: canonicalBlockKind(node.type.name),
        text: node.textContent,
      });
      let point = range.from;
      if (confidence === 'exact' && anchor.selectionInBlock !== undefined) {
        let contentStart = 1;
        for (let i = 0; i < idx; i++) contentStart += doc.child(i).nodeSize;
        point = pmPositionFromTextOffset(node, contentStart, anchor.selectionInBlock) ?? range.from;
      }
      return { blockStart: range.from, blockEnd: range.to, point, confidence };
    },
  };
}
