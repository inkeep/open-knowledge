import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import { type CommentThread, presentCommentTarget } from '@inkeep/openknowledge-core/comments-api';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { expect, onTestFinished, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { setEditorDocument } from '../editor/extensions/doc-context.ts';
import { sharedExtensions } from '../editor/extensions/shared.ts';
import type { CommentsResult } from './v1-client.ts';
import {
  attachPendingCommentAnchor,
  captureCommentSelection,
  commentRangeCannotHoldMark,
  commentTextTarget,
  createAnchoredCommentThread,
  deriveCommentThreadAnchorStates,
  locateCommentThreadRanges,
  reattachCommentThread,
  registerPendingCommentAnchor,
} from './v1-lifecycle.ts';

const ALT = 'Architecture diagram';
const thread: CommentThread = {
  brainId: FIXTURE_BRAIN_ID,
  id: 'thread-1',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
  target: { kind: 'text', quote: null, prefix: null, suffix: null },
  visibility: 'shared',
  createdBy: { userId: 'principal-1', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1000).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [
    {
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: 'message-1',
      threadId: 'thread-1',
      createdBy: { userId: 'principal-1', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'Please check this.',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    },
  ],
};

function editorFor(source: string): Editor {
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: manager.parse(source),
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

test('an empty thread list needs no search through the document', () => {
  const { doc } = editorFor('Text without open discussions').state;
  const scans = vi.spyOn(doc, 'descendants');
  expect(locateCommentThreadRanges(doc, [])).toEqual([]);
  expect(scans).not.toHaveBeenCalled();
});

function countDocumentChanges(editor: Editor): () => number {
  let changes = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) changes += 1;
  });
  return () => changes;
}

function imageEditor(): { editor: Editor; range: { from: number; to: number } } {
  const editor = editorFor(`Intro.\n\n<img src="diagram.png" alt="${ALT}" />\n\nAfter.\n`);
  const from = editor.state.doc.child(0).nodeSize;
  const image = editor.state.doc.nodeAt(from);
  if (image?.type.name !== 'jsxComponent') throw new Error('Expected a block image.');
  return { editor, range: { from, to: from + image.nodeSize } };
}

function apiReturning(onCreate: () => void = () => {}) {
  return {
    create: vi.fn(async (): Promise<CommentsResult<CommentThread>> => {
      onCreate();
      return { ok: true, value: thread };
    }),
    delete: vi.fn(),
    update: vi.fn(),
  };
}

function editorWithSelectedCode() {
  const before = 'const message = "';
  const text = 'selected words';
  const from = before.length + 1;
  const to = from + text.length;
  const editor = editorFor(`\`\`\`ts\n${before}${text}";\n\`\`\`\n`);
  editor.commands.setTextSelection({ from, to });
  return { editor, from, to, text };
}

test('keeps comments as quotes when the document connection has not announced code anchor support', async () => {
  const { editor } = editorWithSelectedCode();
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://localhost/collab',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({ name: 'legacy-doc', websocketProvider });
  setEditorDocument(editor, provider.document, provider);
  onTestFinished(() => {
    provider.destroy();
    websocketProvider.destroy();
    provider.document.destroy();
  });

  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a valid selection inside the code block.');
  expect(commentRangeCannotHoldMark(editor, selection)).toBe(true);
  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'invalid-selection',
  });
  const api = apiReturning();
  expect(
    await createAnchoredCommentThread(
      editor,
      {
        docId: 'doc-1',
        visibility: 'shared',
        body: 'Please check this.',
        selection,
      },
      api,
    ),
  ).toEqual({ ok: true, thread });
  expect(api.create).toHaveBeenCalledWith(
    expect.objectContaining({ target: expect.objectContaining({ quote: selection.text }) }),
  );
  expect(findCommentThreadRange(editor.state.doc, thread.id)).toBeNull();
});

test('creates a thread on the selected text inside a code block', async () => {
  const { editor, from, to, text } = editorWithSelectedCode();
  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a valid selection inside the code block.');
  expect(selection).toEqual({ from, to, text });

  const result = await createAnchoredCommentThread(
    editor,
    {
      docId: 'doc-1',
      visibility: 'shared',
      body: 'Please check this.',
      selection,
    },
    apiReturning(),
  );

  expect(result).toEqual({ ok: true, thread });
  expect(findCommentThreadRange(editor.state.doc, thread.id)).toEqual({
    threadId: thread.id,
    from,
    to,
  });
});

test('an unfamiliar target cannot be placed even if a previous text mark remains', () => {
  const { editor } = editorWithSelectedCode();
  expect(reattachCommentThread(editor, thread.id)).toEqual({ ok: true });
  const changed: CommentThread = { ...thread, target: { kind: 'unknown', raw: { kind: 'image' } } };
  expect(deriveCommentThreadAnchorStates(editor, [changed])).toEqual([
    { thread: changed, anchorState: 'unsupported', anchorText: null },
  ]);
  expect(locateCommentThreadRanges(editor.state.doc, [changed])).toEqual([]);
});

test('re-places a context-lost thread on selected code without changing its Markdown', () => {
  const { editor, from, to, text } = editorWithSelectedCode();
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const before = manager.serialize(editor.getJSON());

  expect(deriveCommentThreadAnchorStates(editor, [thread])).toEqual([
    { thread, anchorState: 'context-lost', anchorText: null },
  ]);
  expect(reattachCommentThread(editor, thread.id)).toEqual({ ok: true });
  expect(locateCommentThreadRanges(editor.state.doc, [thread])).toEqual([
    { threadId: thread.id, from, to },
  ]);
  expect(deriveCommentThreadAnchorStates(editor, [thread])).toEqual([
    { thread, anchorState: 'attached', anchorText: text },
  ]);
  expect(manager.serialize(editor.getJSON())).toBe(before);
});

test('captures an image by its alt text and posts it without a mark', async () => {
  const { editor, range } = imageEditor();

  const selection = captureCommentSelection(editor, range);
  expect(selection).toEqual({ ...range, text: ALT });
  if (selection === null) return;
  const changes = countDocumentChanges(editor);

  const result = await createAnchoredCommentThread(
    editor,
    {
      docId: 'doc-1',
      visibility: 'shared',
      body: 'Please check this.',
      selection,
    },
    apiReturning(),
  );

  expect(commentRangeCannotHoldMark(editor, selection)).toBe(true);
  expect(result).toEqual({ ok: true, thread });
  expect(changes()).toBe(0);
  const target = commentTextTarget(editor, selection);
  expect(target).toMatchObject({ kind: 'text', quote: ALT });
  expect(
    deriveCommentThreadAnchorStates(editor, [{ ...thread, target: presentCommentTarget(target) }]),
  ).toEqual([
    {
      thread: { ...thread, target: presentCommentTarget(target) },
      anchorState: 'attached',
      anchorText: ALT,
    },
  ]);
});

test('reports a lost anchor, not success, when the image is deleted while the comment posts', async () => {
  const { editor, range } = imageEditor();
  const selection = captureCommentSelection(editor, range);
  if (selection === null) throw new Error('Expected a valid selection.');

  const result = await createAnchoredCommentThread(
    editor,
    {
      docId: 'doc-1',
      visibility: 'shared',
      body: 'Please check this.',
      selection,
    },
    apiReturning(() => {
      editor.commands.setContent('<p>x</p>');
    }),
  );

  expect(result).toEqual({ ok: false, stage: 'anchor', reason: 'invalid-selection', thread });
});

test('declines to re-place a comment on a selected image, since it cannot hold the mark', () => {
  const { editor, range } = imageEditor();
  editor.commands.setNodeSelection(range.from);
  const changes = countDocumentChanges(editor);

  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'invalid-selection',
  });
  expect(changes()).toBe(0);
});

test('a text selection can hold the mark', () => {
  const editor = editorFor('Before the selected words and after.');
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 12, 26)),
  );

  expect(commentRangeCannotHoldMark(editor, editor.state.selection)).toBe(false);
});

test('places a requested thread by its mark or, without one, by its quote, and leaves out unrequested marks and threads with neither', () => {
  const editor = editorFor('Before the selected words and after.');
  onTestFinished(() => editor.destroy());
  const from = 'Before the '.length + 1;
  const selection = { from, to: from + 'selected words'.length, text: 'selected words' };
  const quoted = {
    ...thread,
    id: 'quoted',
    target: presentCommentTarget(commentTextTarget(editor, selection)),
  };
  const bare = { ...thread, id: 'bare' };
  editor.commands.setTextSelection({ from: 1, to: 7 });
  editor.commands.setCommentThread(thread.id);
  editor.commands.setTextSelection({ from: 30, to: 35 });
  editor.commands.setCommentThread('unrequested');

  const placed = locateCommentThreadRanges(editor.state.doc, [thread, quoted, bare]);

  expect(new Map(placed.map((range) => [range.threadId, [range.from, range.to]]))).toEqual(
    new Map([
      [thread.id, [1, 7]],
      ['quoted', [selection.from, selection.to]],
    ]),
  );
});

test('a quoted passage that now appears twice is ambiguous, not lost', () => {
  const sentence = 'Before the selected words and after.';
  const editor = editorFor(sentence);
  const quotedThread: CommentThread = {
    ...thread,
    target: { kind: 'text', quote: 'selected words', prefix: 'Before the ', suffix: ' and after.' },
  };
  const rewrittenThread: CommentThread = {
    ...thread,
    target: { kind: 'text', quote: 'words that were rewritten away', prefix: null, suffix: null },
  };
  expect(deriveCommentThreadAnchorStates(editor, [quotedThread])).toEqual([
    { thread: quotedThread, anchorState: 'attached', anchorText: 'selected words' },
  ]);

  editor.commands.insertContentAt(editor.state.doc.content.size - 1, ` ${sentence}`);

  expect(deriveCommentThreadAnchorStates(editor, [quotedThread, rewrittenThread])).toEqual([
    { thread: quotedThread, anchorState: 'ambiguous', anchorText: null },
    { thread: rewrittenThread, anchorState: 'context-lost', anchorText: null },
  ]);
});

test('marks the passage of a queued comment after earlier text moved it', () => {
  const passage = 'selected words';
  const editor = editorFor(`Before the ${passage} and after.`);
  const from = 'Before the '.length + 1;
  const selection = captureCommentSelection(editor, { from, to: from + passage.length });
  if (selection === null) throw new Error('the passage could not be captured');
  registerPendingCommentAnchor('operation-shifted', editor, selection);
  editor.commands.insertContentAt(1, 'New start. ');

  expect(attachPendingCommentAnchor('operation-shifted', 'thread-1')).toBe('marked');

  const range = findCommentThreadRange(editor.state.doc, 'thread-1');
  expect(editor.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(passage);
});
