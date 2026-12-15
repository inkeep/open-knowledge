import { Mark } from '@tiptap/core';
import type { Mark as PmMark, Node as PmNode } from '@tiptap/pm/model';
import type { Command as PmCommand } from '@tiptap/pm/state';
import { COMMENT_THREAD_MARK_NAME } from '../protocol-version.ts';

export { COMMENT_THREAD_MARK_NAME } from '../protocol-version.ts';

export interface CommentThreadRange {
  threadId: string;
  from: number;
  to: number;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    commentThread: {
      setCommentThread: (threadId: string) => ReturnType;
      unsetCommentThread: (threadId: string) => ReturnType;
    };
  }
}

export const CommentThreadMark = Mark.create({
  name: COMMENT_THREAD_MARK_NAME,
  priority: 10,
  excludes: '',
  inclusive: false,

  addAttributes() {
    return {
      threadId: {
        default: null,
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [];
  },

  renderHTML() {
    return ['span', 0];
  },

  addCommands() {
    return {
      setCommentThread:
        (threadId: string) =>
        ({ state, dispatch }) =>
          setCommentThreadMark(threadId)(state, dispatch),
      unsetCommentThread:
        (threadId: string) =>
        ({ state, dispatch }) =>
          clearCommentThreadMark(threadId)(state, dispatch),
    };
  },
});

export function setCommentThreadMark(threadId: string): PmCommand {
  return (state, dispatch) => {
    if (threadId === '') return false;
    const markType = state.schema.marks[COMMENT_THREAD_MARK_NAME];
    if (!markType) return false;
    const { from, to } = state.selection;
    if (from >= to) return false;
    dispatch?.(state.tr.addMark(from, to, markType.create({ threadId })));
    return true;
  };
}

export function clearCommentThreadMark(threadId: string): PmCommand {
  return (state, dispatch) => {
    const markType = state.schema.marks[COMMENT_THREAD_MARK_NAME];
    if (!markType) return false;
    const ranges = findCommentThreadRanges(state.doc).filter(
      (range) => range.threadId === threadId,
    );
    if (ranges.length === 0) return false;
    if (dispatch) {
      const { tr } = state;
      const mark = markType.create({ threadId });
      for (const range of ranges) tr.removeMark(range.from, range.to, mark);
      dispatch(tr);
    }
    return true;
  };
}

export function findCommentThreadRanges(doc: PmNode): CommentThreadRange[] {
  const ranges: CommentThreadRange[] = [];
  const openByThread = new Map<string, CommentThreadRange>();
  doc.descendants((node, pos) => {
    for (const mark of node.marks) {
      const threadId = commentThreadIdOf(mark);
      if (threadId === null) continue;
      const open = openByThread.get(threadId);
      if (open !== undefined && open.to === pos) {
        open.to = pos + node.nodeSize;
      } else {
        const range: CommentThreadRange = { threadId, from: pos, to: pos + node.nodeSize };
        ranges.push(range);
        openByThread.set(threadId, range);
      }
    }
    return true;
  });
  return ranges.sort((a, b) => a.from - b.from);
}

export function findCommentThreadRangesByThread(
  doc: PmNode,
): ReadonlyMap<string, readonly CommentThreadRange[]> {
  const byThread = new Map<string, CommentThreadRange[]>();
  for (const range of findCommentThreadRanges(doc)) {
    const pieces = byThread.get(range.threadId);
    if (pieces === undefined) byThread.set(range.threadId, [range]);
    else pieces.push(range);
  }
  return byThread;
}

export function findCommentThreadRange(doc: PmNode, threadId: string): CommentThreadRange | null {
  return findCommentThreadRanges(doc).find((range) => range.threadId === threadId) ?? null;
}

function commentThreadIdOf(mark: PmMark): string | null {
  if (mark.type.name !== COMMENT_THREAD_MARK_NAME) return null;
  const threadId: unknown = mark.attrs.threadId;
  return typeof threadId === 'string' && threadId.length > 0 ? threadId : null;
}
