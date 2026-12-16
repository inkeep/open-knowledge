import type { Nodes as MdastNode } from 'mdast';
import {
  type EntityReferenceSpan,
  type EscapeProvenanceEntry,
  hasEscapeProvenance,
} from './mdast-augmentation.ts';

function shiftedBy<T extends { offset: number }>(entries: readonly T[], shift: number): T[] {
  return entries.map((entry) => ({ ...entry, offset: entry.offset + shift }));
}

export function coalesceEscapedTextRuns(node: MdastNode): void {
  if (!('children' in node) || !Array.isArray(node.children)) return;
  const children: MdastNode[] = node.children;
  for (const child of children) coalesceEscapedTextRuns(child);
  let kept = 0;
  let left: MdastNode | undefined;
  let leftEscapedChars: EscapeProvenanceEntry[] | null = null;
  let mergedEscapedChars: EscapeProvenanceEntry[] | undefined;
  let mergedEntityRefSpans: EntityReferenceSpan[] | undefined;
  for (const right of children) {
    const rightEscapedChars = hasEscapeProvenance(right.data) ? right.data.escapedChars : null;
    if (
      left?.type !== 'text' ||
      right.type !== 'text' ||
      typeof left.data?.sourceRaw === 'string' ||
      typeof right.data?.sourceRaw === 'string' ||
      (leftEscapedChars === null && rightEscapedChars === null)
    ) {
      children[kept++] = right;
      left = right;
      leftEscapedChars = rightEscapedChars;
      mergedEscapedChars = undefined;
      mergedEntityRefSpans = undefined;
      continue;
    }
    const leftLength = left.value.length;
    left.value += right.value;
    left.data ??= {};
    const escapedChars = shiftedBy(rightEscapedChars ?? [], leftLength);
    if (mergedEscapedChars === undefined) {
      mergedEscapedChars = [...(leftEscapedChars ?? []), ...escapedChars];
      left.data.escapedChars = mergedEscapedChars;
      leftEscapedChars = mergedEscapedChars;
    } else {
      for (const entry of escapedChars) mergedEscapedChars.push(entry);
    }
    if (right.data?.entityRefSpans?.length) {
      const entityRefSpans = shiftedBy(right.data.entityRefSpans, leftLength);
      if (mergedEntityRefSpans === undefined) {
        mergedEntityRefSpans = [...(left.data.entityRefSpans ?? []), ...entityRefSpans];
        left.data.entityRefSpans = mergedEntityRefSpans;
      } else {
        for (const span of entityRefSpans) mergedEntityRefSpans.push(span);
      }
    }
  }
  children.length = kept;
}
