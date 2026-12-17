import {
  commentRangesQuoteText,
  createAnchorReporter,
  findCommentThreadRangesByThread,
  normalizeBridge,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type {
  CommentTarget,
  ServedCommentThreadPassage,
} from '@inkeep/openknowledge-core/comments-api';
import type { Node as PmNode } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { mdManager, schema } from '../md-manager.ts';
import { withPreservedCommentThreadMarks } from './mark-bridge.ts';

export interface CommentPassageThread {
  readonly threadId: string;
  readonly target: CommentTarget;
}

interface ThreadPassages {
  readonly passages: ReadonlyMap<string, ServedCommentThreadPassage>;
  readonly searched: number;
}

function commentThreadPassages(
  doc: PmNode,
  threads: readonly CommentPassageThread[],
): ThreadPassages {
  const marked = findCommentThreadRangesByThread(doc);
  let resolveQuote: ReturnType<typeof createAnchorReporter> | undefined;
  const passages = new Map<string, ServedCommentThreadPassage>();
  let searched = 0;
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
    resolveQuote ??= createAnchorReporter(doc, { evidence: 'full' });
    searched += 1;
    const located = resolveQuote(quote, { prefix, suffix });
    passages.set(
      threadId,
      located.kind === 'found'
        ? { kind: 'current', text: commentRangesQuoteText(doc, [located.range]) }
        : { kind: 'lost', reason: located.kind === 'ambiguous' ? 'ambiguous' : null },
    );
  }
  return { passages, searched };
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

export interface CommentPassageReading extends ThreadPassages {
  readonly body: SavedBodyVerdict;
}

export function commentThreadPassagesInDocument(
  document: Y.Doc,
  threads: readonly CommentPassageThread[],
): CommentPassageReading {
  const { doc, verdict } = savedBody(document);
  return { ...commentThreadPassages(doc, threads), body: verdict };
}
