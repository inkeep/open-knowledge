import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { acceptsRenderedInput } from '../diff-presentation/protocol';
import { compareBlocks, type MarkChange, type SpanChange } from './block-diff';

export type { MarkChange, SpanChange } from './block-diff';

export interface RenderedDiff {
  ok: true;
  afterDoc: PMNode;
  beforeDoc: PMNode;
  changes: readonly SpanChange[];
  markChanges: readonly MarkChange[];
}

export type RenderedDiffResult =
  | RenderedDiff
  | { ok: false; reason: 'parse'; error: unknown }
  | { ok: false; reason: 'ceiling' };

export function buildRenderedDiff(
  before: string,
  after: string,
  schema: Schema,
  md: MarkdownManager,
): RenderedDiffResult {
  if (!acceptsRenderedInput(before, after)) {
    return { ok: false, reason: 'ceiling' };
  }
  let beforeDoc: PMNode;
  let afterDoc: PMNode;
  try {
    beforeDoc = schema.nodeFromJSON(md.parseWithFallback(before));
    afterDoc = schema.nodeFromJSON(md.parseWithFallback(after));
  } catch (error) {
    return { ok: false, reason: 'parse', error };
  }
  const comparison = compareBlocks(beforeDoc, afterDoc);
  if (!comparison.ok) return comparison;
  return { ...comparison, beforeDoc, afterDoc };
}
