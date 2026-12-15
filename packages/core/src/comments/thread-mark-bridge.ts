import type { Node as PMNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import {
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRanges,
} from '../extensions/comment-thread-mark.ts';
import { buildTextIndex, captureSelectionContext, createAnchorResolver } from './anchor-search.ts';
import { commentQuoteText } from './leaf-text.ts';
import { findAllPassages } from './passage-match.ts';

export interface CommentThreadAnchor {
  readonly threadId: string;
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly uniqueInSource: boolean;
}

export function captureCommentThreadAnchors(doc: PMNode): CommentThreadAnchor[] {
  const ranges = findCommentThreadRanges(doc);
  if (ranges.length === 0) return [];

  const sourceText = buildTextIndex(doc).text;
  const anchors: CommentThreadAnchor[] = [];
  for (const range of ranges) {
    const quote = commentQuoteText(doc, range.from, range.to);
    if (quote.length === 0) continue;
    anchors.push({
      threadId: range.threadId,
      quote,
      ...captureSelectionContext(doc, range.from, range.to),
      uniqueInSource: findAllPassages(sourceText, quote, { syntaxIn: 'needle' }).length === 1,
    });
  }
  return anchors;
}

export function reattachCommentThreadMarks(
  doc: PMNode,
  anchors: readonly CommentThreadAnchor[],
): PMNode {
  if (anchors.length === 0) return doc;
  const markType = doc.type.schema.marks[COMMENT_THREAD_MARK_NAME];
  if (markType === undefined) return doc;

  const resolveUnique = createAnchorResolver(doc, { onAmbiguous: 'reject' });
  const resolveRepeated = createAnchorResolver(doc, {
    onAmbiguous: 'reject',
    evidence: 'full',
  });
  let transform: Transform | null = null;
  for (const anchor of anchors) {
    const resolve = anchor.uniqueInSource ? resolveUnique : resolveRepeated;
    const range = resolve(anchor.quote, { prefix: anchor.prefix, suffix: anchor.suffix });
    if (range === null) continue;
    transform ??= new Transform(doc);
    transform.addMark(range.from, range.to, markType.create({ threadId: anchor.threadId }));
  }
  return transform === null ? doc : transform.doc;
}
