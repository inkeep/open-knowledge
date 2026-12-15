import {
  commentRangesQuoteText,
  createAnchorResolver,
  findCommentThreadRangesByThread,
  normalizeBridge,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type { CommentTarget, CommentThreadPassage } from '@inkeep/openknowledge-core/comments-api';
import type { Node as PmNode } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { mdManager, schema } from '../md-manager.ts';
import { withPreservedCommentThreadMarks } from './mark-bridge.ts';

export interface CommentPassageThread {
  readonly threadId: string;
  readonly target: CommentTarget;
}

type QuoteResolver = ReturnType<typeof createAnchorResolver>;

function commentThreadPassages(
  doc: PmNode,
  threads: readonly CommentPassageThread[],
): ReadonlyMap<string, CommentThreadPassage> {
  const marked = findCommentThreadRangesByThread(doc);
  let resolveQuote: QuoteResolver | undefined;
  let resolveBestQuote: QuoteResolver | undefined;
  const passages = new Map<string, CommentThreadPassage>();
  for (const { threadId, target } of threads) {
    if (target.kind !== 'text') continue;
    const markedPieces = marked.get(threadId);
    if (markedPieces !== undefined) {
      passages.set(threadId, {
        kind: 'current',
        text: commentRangesQuoteText(doc, markedPieces),
      });
      continue;
    }
    const { quote, prefix, suffix } = target;
    if (quote === undefined) {
      passages.set(threadId, { kind: 'lost', reason: null });
      continue;
    }
    const context = { prefix, suffix };
    resolveQuote ??= createAnchorResolver(doc, { onAmbiguous: 'reject', evidence: 'full' });
    const located = resolveQuote(quote, context);
    if (located !== null) {
      passages.set(threadId, { kind: 'current', text: commentRangesQuoteText(doc, [located]) });
      continue;
    }
    resolveBestQuote ??= createAnchorResolver(doc, { onAmbiguous: 'best', evidence: 'full' });
    passages.set(
      threadId,
      resolveBestQuote(quote, context) === null
        ? { kind: 'lost', reason: null }
        : { kind: 'lost', reason: 'ambiguous' },
    );
  }
  return passages;
}

export type SavedBodyVerdict = 'fragment-only' | 'settled' | 'source-ahead';

interface SavedBody {
  readonly doc: PmNode;
  readonly verdict: SavedBodyVerdict;
}

function savedBody(document: Y.Doc): SavedBody {
  const fragment = document.getXmlFragment('default');
  const editor = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  const source = document.getText('source').toString();
  if (source.length === 0) return { doc: editor, verdict: 'fragment-only' };
  const { body } = stripFrontmatter(source);
  if (normalizeBridge(mdManager.serialize(editor.toJSON())) === normalizeBridge(body))
    return { doc: editor, verdict: 'settled' };
  const parsed = schema.nodeFromJSON(mdManager.parseWithFallback(body));
  return {
    doc: withPreservedCommentThreadMarks(fragment, schema, parsed, editor),
    verdict: 'source-ahead',
  };
}

export interface CommentPassageReading {
  readonly passages: ReadonlyMap<string, CommentThreadPassage>;
  readonly body: SavedBodyVerdict;
}

export function commentThreadPassagesInDocument(
  document: Y.Doc,
  threads: readonly CommentPassageThread[],
): CommentPassageReading {
  const { doc, verdict } = savedBody(document);
  return { passages: commentThreadPassages(doc, threads), body: verdict };
}
