import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { commentRangesQuoteText } from '../comments/leaf-text.ts';
import { MarkdownManager } from '../markdown/index.ts';
import {
  COMMENT_THREAD_MARK_NAME,
  clearCommentThreadMark,
  findCommentThreadRange,
  findCommentThreadRanges,
  findCommentThreadRangesByThread,
  setCommentThreadMark,
} from './comment-thread-mark.ts';
import { sharedExtensions } from './shared.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function docFromMarkdown(markdown: string): PmNode {
  return schema.nodeFromJSON(mdManager.parse(markdown));
}

function stateFor(markdown: string): EditorState {
  return EditorState.create({ schema, doc: docFromMarkdown(markdown) });
}

function selecting(state: EditorState, from: number, to: number): EditorState {
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
}

function runCommand(
  state: EditorState,
  command: ReturnType<typeof setCommentThreadMark>,
): { applied: boolean; next: EditorState } {
  let next = state;
  const applied = command(state, (tr) => {
    next = state.apply(tr);
  });
  return { applied, next };
}

function commentThread(
  state: EditorState,
  from: number,
  to: number,
  threadId: string,
): EditorState {
  const selected = selecting(state, from, to);
  const { applied, next } = runCommand(selected, setCommentThreadMark(threadId));
  expect(applied).toBe(true);
  return next;
}

function markedText(doc: PmNode, threadId: string): string {
  const range = findCommentThreadRange(doc, threadId);
  return range ? doc.textBetween(range.from, range.to) : '';
}

describe('shared schema registration', () => {
  test('the collaborative thread mark is a distinct schema mark', () => {
    expect(schema.marks[COMMENT_THREAD_MARK_NAME]).toBeDefined();
    expect(COMMENT_THREAD_MARK_NAME).not.toBe('comment');
  });

  test('the markdown-syntax comment mark keeps its own attributes', () => {
    expect(Object.keys(schema.marks.comment.spec.attrs ?? {})).toEqual(['sourceForm']);
  });

  test('the thread mark stores exactly one threadId attribute', () => {
    expect(Object.keys(schema.marks[COMMENT_THREAD_MARK_NAME].spec.attrs ?? {})).toEqual([
      'threadId',
    ]);
  });

  test('parsing standard markdown never creates the thread mark', () => {
    const doc = docFromMarkdown(
      'Prose with %%a note%% and <!-- another --> plus <span data-comment-mark>x</span>.',
    );
    expect(findCommentThreadRanges(doc)).toEqual([]);
  });
});

describe('applying the thread mark over a selection', () => {
  test('a non-empty selection becomes a locatable range', () => {
    const next = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    expect(markedText(next.doc, 'thread-1')).toBe('quick');
  });

  test('an empty selection is refused', () => {
    const state = selecting(stateFor('The quick brown fox.'), 5, 5);
    expect(runCommand(state, setCommentThreadMark('thread-1')).applied).toBe(false);
  });

  test('an empty thread id is refused', () => {
    const state = selecting(stateFor('The quick brown fox.'), 5, 10);
    expect(runCommand(state, setCommentThreadMark('')).applied).toBe(false);
  });

  test('two threads can overlap the same words', () => {
    const first = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const both = commentThread(first, 5, 16, 'thread-2');
    expect(markedText(both.doc, 'thread-1')).toBe('quick');
    expect(markedText(both.doc, 'thread-2')).toBe('quick brown');
  });

  test('ranges from separate paragraphs are reported separately', () => {
    const state = stateFor('First para.\n\nSecond para.');
    const withFirst = commentThread(state, 1, 6, 'thread-1');
    const withBoth = commentThread(withFirst, 14, 20, 'thread-2');
    expect(findCommentThreadRanges(withBoth.doc).map((range) => range.threadId)).toEqual([
      'thread-1',
      'thread-2',
    ]);
  });
});

describe('removing the thread mark', () => {
  test('clearing a thread leaves its text and drops only that thread', () => {
    const first = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const both = commentThread(first, 11, 16, 'thread-2');
    const { applied, next } = runCommand(both, clearCommentThreadMark('thread-1'));
    expect(applied).toBe(true);
    expect(next.doc.textContent).toBe('The quick brown fox.');
    expect(findCommentThreadRange(next.doc, 'thread-1')).toBeNull();
    expect(markedText(next.doc, 'thread-2')).toBe('brown');
  });

  test('clearing an unknown thread reports no change', () => {
    const state = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    expect(runCommand(state, clearCommentThreadMark('thread-9')).applied).toBe(false);
  });
});

describe('the mark travels with ordinary editing', () => {
  test('an edit before the range keeps the mark on the same words', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const edited = marked.apply(marked.tr.insertText('very ', 1));
    expect(markedText(edited.doc, 'thread-1')).toBe('quick');
  });

  test('an edit after the range keeps the mark on the same words', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const edited = marked.apply(marked.tr.insertText(' Tail.', marked.doc.content.size - 1));
    expect(markedText(edited.doc, 'thread-1')).toBe('quick');
  });

  test('typing immediately after the range does not extend the mark', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const edited = marked.apply(marked.tr.insertText('er', 10));
    expect(markedText(edited.doc, 'thread-1')).toBe('quick');
  });

  test('deleting all marked content removes the mark', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const edited = marked.apply(marked.tr.delete(5, 10));
    expect(findCommentThreadRange(edited.doc, 'thread-1')).toBeNull();
  });

  test('deleting part of the marked content keeps the mark on the remainder', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const edited = marked.apply(marked.tr.delete(5, 7));
    expect(markedText(edited.doc, 'thread-1')).toBe('ick');
  });
});

describe('the mark survives Yjs replication', () => {
  function seedFragment(doc: Y.Doc, pmDoc: PmNode): Y.XmlFragment {
    const fragment = doc.getXmlFragment('default');
    updateYFragment(doc, fragment, pmDoc, { mapping: new Map(), isOMark: new Map() });
    return fragment;
  }

  test('a remote peer receives the same threadId on the same words', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const origin = new Y.Doc();
    seedFragment(origin, marked.doc);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(origin));

    const replicated = yXmlFragmentToProseMirrorRootNode(peer.getXmlFragment('default'), schema);
    expect(markedText(replicated, 'thread-1')).toBe('quick');
  });

  test('a structured edit elsewhere in the document preserves the mark', () => {
    const marked = commentThread(
      stateFor('The quick brown fox.\n\nSecond para.'),
      5,
      10,
      'thread-1',
    );
    const origin = new Y.Doc();
    const fragment = seedFragment(origin, marked.doc);

    const edited = marked.apply(marked.tr.insertText(' Appended.', marked.doc.content.size - 1));
    updateYFragment(origin, fragment, edited.doc, { mapping: new Map(), isOMark: new Map() });

    const readBack = yXmlFragmentToProseMirrorRootNode(fragment, schema);
    expect(readBack.textContent).toContain('Appended.');
    expect(markedText(readBack, 'thread-1')).toBe('quick');
  });
});

describe('markdown serialization carries no thread metadata', () => {
  test('a commented range serializes as plain text', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    expect(mdManager.serialize(marked.doc.toJSON()).trim()).toBe('The quick brown fox.');
  });

  test('a thread split across table cells keeps every piece, and quotes them all in order', () => {
    const table = stateFor('| Step | Owner |\n| --- | --- |\n| Invite people | Admin |');
    const cell = (phrase: string) => {
      let from = -1;
      table.doc.descendants((node, pos) => {
        if (from === -1 && node.isText && node.text?.includes(phrase))
          from = pos + node.text.indexOf(phrase);
        return from === -1;
      });
      return { from, to: from + phrase.length };
    };
    const invite = cell('Invite people');
    const admin = cell('Admin');
    const first = commentThread(table, invite.from, invite.to, 'thread-1');
    const split = commentThread(first, admin.from, admin.to, 'thread-1');

    const pieces = findCommentThreadRangesByThread(split.doc).get('thread-1') ?? [];
    expect(pieces).toHaveLength(2);
    expect(commentRangesQuoteText(split.doc, pieces)).toBe('Invite people\nAdmin');
  });

  test('serialization is byte-identical with and without the mark', () => {
    const plain = stateFor('The quick brown fox.\n\nSecond **para**.');
    const marked = commentThread(plain, 5, 10, 'thread-1');
    expect(mdManager.serialize(marked.doc.toJSON())).toBe(mdManager.serialize(plain.doc.toJSON()));
  });

  test('a markdown-syntax comment inside a commented range still round-trips', () => {
    const plain = stateFor('Prose %%hidden note%% tail.');
    const marked = commentThread(plain, 1, plain.doc.content.size - 1, 'thread-1');
    const serialized = mdManager.serialize(marked.doc.toJSON());
    expect(serialized).toContain('%%hidden note%%');
    expect(serialized).not.toContain('thread-1');
  });

  test('the rendered DOM spec exposes no thread identity', () => {
    const marked = commentThread(stateFor('The quick brown fox.'), 5, 10, 'thread-1');
    const range = findCommentThreadRange(marked.doc, 'thread-1');
    if (!range) throw new Error('expected a marked range');
    const mark = marked.doc
      .nodeAt(range.from)
      ?.marks.find((candidate) => candidate.type.name === COMMENT_THREAD_MARK_NAME);
    if (!mark) throw new Error('expected the thread mark on the marked node');
    const spec = mark.type.spec.toDOM?.(mark, true);
    expect(JSON.stringify(spec)).not.toContain('thread-1');
    expect(JSON.stringify(spec)).not.toContain('comment-thread');
  });
});
