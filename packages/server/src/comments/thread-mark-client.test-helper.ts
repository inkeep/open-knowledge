import { COMMENT_THREAD_MARK_NAME, findCommentThreadRanges } from '@inkeep/openknowledge-core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { schema } from '../md-manager.ts';

function markRange(
  document: Y.Doc,
  find: (node: PMNode) => { from: number; to: number } | undefined,
  threadId: string,
): void {
  const fragment = document.getXmlFragment('default');
  const node = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  const range = find(node);
  if (range === undefined) throw new Error('nothing in the fragment to mark');
  const markType = schema.marks[COMMENT_THREAD_MARK_NAME];
  if (markType === undefined) throw new Error('schema has no comment thread mark');
  const marked = new Transform(node).addMark(
    range.from,
    range.to,
    markType.create({ threadId }),
  ).doc;
  document.transact(() => {
    updateYFragment(document, fragment, marked, { mapping: new Map(), isOMark: new Map() });
  });
}

export function markPhraseInFragment(document: Y.Doc, phrase: string, threadId: string): void {
  markRange(
    document,
    (root) => {
      let range: { from: number; to: number } | undefined;
      root.descendants((child, pos) => {
        if (range !== undefined || !child.isText || child.text == null) return true;
        const at = child.text.indexOf(phrase);
        if (at !== -1) range = { from: pos + at, to: pos + at + phrase.length };
        return true;
      });
      return range;
    },
    threadId,
  );
}

export function markNodeInFragment(document: Y.Doc, nodeType: string, threadId: string): void {
  markRange(
    document,
    (root) => {
      let range: { from: number; to: number } | undefined;
      root.descendants((child, pos) => {
        if (range === undefined && child.type.name === nodeType)
          range = { from: pos, to: pos + child.nodeSize };
        return range === undefined;
      });
      return range;
    },
    threadId,
  );
}

export function anchoredThreadsInUpdates(updates: readonly Uint8Array[]): {
  threadId: string;
  text: string;
}[] {
  const document = new Y.Doc();
  try {
    for (const update of updates) Y.applyUpdate(document, update);
    const node = yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);
    return findCommentThreadRanges(node).map((range) => ({
      threadId: range.threadId,
      text: node.textBetween(range.from, range.to),
    }));
  } finally {
    document.destroy();
  }
}
