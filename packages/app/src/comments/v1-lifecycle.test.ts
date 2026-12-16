import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import { type CommentThread, presentCommentTarget } from '@inkeep/openknowledge-core/comments-api';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { sharedExtensions } from '../editor/extensions/shared.ts';
import type { CommentsFailure, CommentsResult } from './v1-client.ts';
import {
  attachPendingCommentAnchor,
  captureCommentSelection,
  commentMarkCleanupNeeded,
  commentTextTarget,
  createAnchoredCommentThread,
  deleteAnchoredCommentThread,
  deriveCommentThreadAnchorState,
  deriveCommentThreadAnchorStates,
  locateQuotedCommentRange,
  reattachCommentThread,
  registerPendingCommentAnchor,
  releasePendingCommentAnchor,
  setCommentThreadStatus,
} from './v1-lifecycle.ts';

const TEXT = 'Before the selected words and after.';
const SELECTED = 'selected words';
const THREAD_ID = 'thread-1';

const thread: CommentThread = {
  brainId: FIXTURE_BRAIN_ID,
  id: THREAD_ID,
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
      threadId: THREAD_ID,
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

const unavailable: CommentsFailure = {
  ok: false,
  reason: 'unavailable',
  status: 503,
  source: 'api',
};

interface ApiStub {
  create: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
}

beforeAll(async () => {
  const { installDomGlobals } = await import('../editor/walk-currency-test-harness.ts');
  installDomGlobals();
});

function createEditor(): Editor {
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  return new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: manager.parse(TEXT),
  });
}

function selectWords(editor: Editor) {
  const from = TEXT.indexOf(SELECTED) + 1;
  const to = from + SELECTED.length;
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );
  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a valid selection.');
  return selection;
}

function apiStub(overrides: Partial<ApiStub> = {}): ApiStub {
  return {
    create: vi.fn(
      async (): Promise<CommentsResult<CommentThread>> => ({ ok: true, value: thread }),
    ),
    delete: vi.fn(async (): Promise<CommentsResult<string>> => ({ ok: true, value: THREAD_ID })),
    update: vi.fn(async (_threadId: string, update: { status: 'open' | 'resolved' }) => ({
      ok: true as const,
      value: { ...thread, status: update.status },
    })),
    ...overrides,
  };
}

async function withEditor(run: (editor: Editor) => Promise<void> | void): Promise<void> {
  const editor = createEditor();
  try {
    await run(editor);
  } finally {
    if (!editor.isDestroyed) editor.destroy();
  }
}

describe('thread creation and anchor coordination', () => {
  test('creates the thread before applying its returned id to the captured range', async () => {
    await withEditor(async (editor) => {
      const selection = selectWords(editor);
      const api = apiStub();

      const result = await createAnchoredCommentThread(
        editor,
        {
          docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          visibility: 'shared',
          body: 'Please check this.',
          selection,
        },
        api,
      );

      expect(result).toEqual({ ok: true, thread });
      expect(api.create).toHaveBeenCalledWith({
        docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        target: { kind: 'text', quote: SELECTED, prefix: 'Before the ', suffix: ' and after.' },
        visibility: 'shared',
        body: 'Please check this.',
      });
      const range = findCommentThreadRange(editor.state.doc, THREAD_ID);
      expect(range).not.toBeNull();
      expect(editor.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(SELECTED);
    });
  });

  test('does not create a thread for an invalid selection', async () => {
    await withEditor(async (editor) => {
      const api = apiStub();
      const result = await createAnchoredCommentThread(
        editor,
        {
          docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          visibility: 'private',
          body: 'Private note',
          selection: { from: 2, to: 2, text: '' },
        },
        api,
      );

      expect(result).toEqual({ ok: false, stage: 'selection', reason: 'invalid-selection' });
      expect(api.create).not.toHaveBeenCalled();
    });
  });

  test('keeps a newly created thread when the captured text changed before marking', async () => {
    await withEditor(async (editor) => {
      const selection = selectWords(editor);
      const api = apiStub({
        create: vi.fn(async () => {
          editor.view.dispatch(editor.state.tr.insertText('changed', selection.from, selection.to));
          return { ok: true as const, value: thread };
        }),
      });

      const result = await createAnchoredCommentThread(
        editor,
        {
          docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          visibility: 'shared',
          body: 'Please check this.',
          selection,
        },
        api,
      );

      expect(result).toMatchObject({
        ok: false,
        stage: 'anchor',
        reason: 'selection-changed',
      });
      expect(api.delete).not.toHaveBeenCalled();
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
    });
  });

  test('keeps the created thread when the editor becomes unavailable', async () => {
    await withEditor(async (editor) => {
      const selection = selectWords(editor);
      const api = apiStub({
        create: vi.fn(async () => {
          editor.destroy();
          return { ok: true as const, value: thread };
        }),
        delete: vi.fn(async () => unavailable),
      });

      const result = await createAnchoredCommentThread(
        editor,
        {
          docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          visibility: 'shared',
          body: 'Please check this.',
          selection,
        },
        api,
      );

      expect(result).toMatchObject({
        ok: false,
        stage: 'anchor',
        reason: 'editor-unavailable',
      });
      expect(api.delete).not.toHaveBeenCalled();
    });
  });

  test('coalesces two simultaneous submissions of the same captured comment', async () => {
    await withEditor(async (editor) => {
      const selection = selectWords(editor);
      const { promise: created, resolve } = Promise.withResolvers<CommentsResult<CommentThread>>();
      const api = apiStub({ create: vi.fn(() => created) });
      const request = {
        docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        visibility: 'shared' as const,
        body: 'Please check this.',
        selection,
      };

      const first = createAnchoredCommentThread(editor, request, api);
      const second = createAnchoredCommentThread(editor, request, api);
      resolve({ ok: true, value: thread });

      expect(await first).toEqual({ ok: true, thread });
      expect(await second).toEqual({ ok: true, thread });
      expect(api.create).toHaveBeenCalledTimes(1);
    });
  });
});

describe('pending anchors of queued comments', () => {
  test('marks the captured range once its queued comment posts', async () => {
    await withEditor((editor) => {
      registerPendingCommentAnchor('operation-posted', editor, selectWords(editor));

      expect(attachPendingCommentAnchor('operation-posted', THREAD_ID)).toBe('marked');

      const range = findCommentThreadRange(editor.state.doc, THREAD_ID);
      expect(editor.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(SELECTED);
      expect(attachPendingCommentAnchor('operation-posted', 'thread-2')).toBe('missing');
    });
  });

  test('leaves the text unmarked when a released queued comment later reports a thread', async () => {
    await withEditor((editor) => {
      registerPendingCommentAnchor('operation-refused', editor, selectWords(editor));

      releasePendingCommentAnchor('operation-refused');

      expect(attachPendingCommentAnchor('operation-refused', THREAD_ID)).toBe('missing');
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
    });
  });
});

describe('thread deletion and anchor coordination', () => {
  test('keeps the mark when the API deletion fails', async () => {
    await withEditor(async (editor) => {
      const selection = selectWords(editor);
      editor.commands.setCommentThread(THREAD_ID);
      const api = apiStub({ delete: vi.fn(async () => unavailable) });

      const result = await deleteAnchoredCommentThread(editor, THREAD_ID, api);

      expect(result).toEqual({ ok: false, stage: 'thread-delete', failure: unavailable });
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).not.toBeNull();
      expect(editor.state.doc.textBetween(selection.from, selection.to)).toBe(SELECTED);
    });
  });

  test('removes the mark only after a successful API deletion', async () => {
    await withEditor(async (editor) => {
      selectWords(editor);
      editor.commands.setCommentThread(THREAD_ID);
      const api = apiStub();

      const result = await deleteAnchoredCommentThread(editor, THREAD_ID, api);

      expect(result).toEqual({ ok: true, threadId: THREAD_ID });
      expect(api.delete).toHaveBeenCalledWith(THREAD_ID);
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
      expect(editor.state.doc.textContent).toBe(TEXT);
    });
  });

  test('reports an editor failure after deletion instead of hiding divergence', async () => {
    await withEditor(async (editor) => {
      selectWords(editor);
      editor.commands.setCommentThread(THREAD_ID);
      const api = apiStub({
        delete: vi.fn(async () => {
          editor.destroy();
          return { ok: true as const, value: THREAD_ID };
        }),
      });

      const result = await deleteAnchoredCommentThread(editor, THREAD_ID, api);

      expect(result).toEqual({
        ok: false,
        stage: 'anchor-remove',
        threadId: THREAD_ID,
        reason: 'editor-unavailable',
      });
    });
  });
});

describe('derived anchor state and lifecycle changes', () => {
  test('derives attached and context-lost without changing thread lifecycle state', async () => {
    await withEditor((editor) => {
      selectWords(editor);
      editor.commands.setCommentThread(THREAD_ID);
      const missing = { ...thread, id: 'thread-2', status: 'resolved' as const };

      expect(deriveCommentThreadAnchorState(editor, THREAD_ID)).toBe('attached');
      expect(deriveCommentThreadAnchorStates(editor, [thread, missing])).toEqual([
        { thread, anchorState: 'attached', anchorText: SELECTED },
        { thread: missing, anchorState: 'context-lost', anchorText: null },
      ]);
      expect(missing.status).toBe('resolved');
    });
  });

  test('re-places a context-lost thread on the current selection', async () => {
    await withEditor((editor) => {
      selectWords(editor);

      expect(deriveCommentThreadAnchorState(editor, THREAD_ID)).toBe('context-lost');
      expect(reattachCommentThread(editor, THREAD_ID)).toEqual({ ok: true });
      expect(deriveCommentThreadAnchorState(editor, THREAD_ID)).toBe('attached');
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toMatchObject({
        from: TEXT.indexOf(SELECTED) + 1,
        to: TEXT.indexOf(SELECTED) + 1 + SELECTED.length,
      });
    });
  });

  test('treats a property thread as attached without an editor mark', async () => {
    await withEditor((editor) => {
      const propertyThread: CommentThread = {
        ...thread,
        target: { kind: 'property', key: 'status', path: [] },
      };

      expect(deriveCommentThreadAnchorStates(editor, [propertyThread])).toEqual([
        { thread: propertyThread, anchorState: 'attached', anchorText: null },
      ]);
    });
  });

  test('treats a document-level thread as attached without an editor mark', async () => {
    await withEditor((editor) => {
      const documentThread: CommentThread = { ...thread, target: { kind: 'document' } };
      expect(deriveCommentThreadAnchorStates(editor, [documentThread])).toEqual([
        { thread: documentThread, anchorState: 'attached', anchorText: null },
      ]);
    });
  });

  test('locates an agent comment by its quoted passage without an editor mark', async () => {
    await withEditor((editor) => {
      const quotedThread: CommentThread = {
        ...thread,
        target: { kind: 'text', quote: SELECTED, prefix: 'the ', suffix: ' and' },
      };
      expect(deriveCommentThreadAnchorStates(editor, [quotedThread])).toEqual([
        { thread: quotedThread, anchorState: 'attached', anchorText: SELECTED },
      ]);
    });
  });

  test.each(['resolved', 'open'] as const)(
    '%s changes only the SQLite lifecycle status',
    async (status) => {
      await withEditor(async (editor) => {
        selectWords(editor);
        editor.commands.setCommentThread(THREAD_ID);
        const api = apiStub();

        const result = await setCommentThreadStatus(THREAD_ID, status, api);

        expect(result.ok).toBe(true);
        expect(api.update).toHaveBeenCalledWith(THREAD_ID, { status });
        expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).not.toBeNull();
      });
    },
  );
});

describe('quote anchors', () => {
  test('captures the selected passage with the text around it', async () => {
    await withEditor((editor) => {
      const selection = selectWords(editor);

      const target = commentTextTarget(editor, selection);

      expect(target).toEqual({
        kind: 'text',
        quote: SELECTED,
        prefix: 'Before the ',
        suffix: ' and after.',
      });
      expect(
        locateQuotedCommentRange(editor.state.doc, {
          ...thread,
          target: presentCommentTarget(target),
        }),
      ).toEqual({
        from: selection.from,
        to: selection.to,
      });
    });
  });

  test('finds the passage again after earlier text moves it', async () => {
    await withEditor((editor) => {
      const target = commentTextTarget(editor, selectWords(editor));
      editor.commands.insertContentAt(1, 'New start. ');

      const range = locateQuotedCommentRange(editor.state.doc, {
        ...thread,
        target: presentCommentTarget(target),
      });

      expect(editor.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(SELECTED);
    });
  });

  test('sends no quote for a passage too long to post', () => {
    const passage = 'x'.repeat(1_048_576);
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: passage }] }],
      },
    });
    try {
      const selection = captureCommentSelection(editor, { from: 1, to: 1 + passage.length });
      if (selection === null) throw new Error('Expected a valid selection.');

      expect(commentTextTarget(editor, selection)).toEqual({ kind: 'text' });
    } finally {
      editor.destroy();
    }
  });
});

describe('read-only editors', () => {
  test('needs mark cleanup on delete only for an editable editor or a thread with a mark', async () => {
    await withEditor((editor) => {
      selectWords(editor);
      editor.commands.setCommentThread(THREAD_ID);

      expect(commentMarkCleanupNeeded(editor, 'thread-2')).toBe(true);
      editor.setEditable(false);
      expect(commentMarkCleanupNeeded(editor, THREAD_ID)).toBe(true);
      expect(commentMarkCleanupNeeded(editor, 'thread-2')).toBe(false);
    });
  });

  function countDocumentChanges(editor: Editor): () => number {
    let changes = 0;
    editor.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) changes += 1;
    });
    return () => changes;
  }

  test('creates a quote-anchored thread without changing the document', async () => {
    await withEditor(async (editor) => {
      const selection = selectWords(editor);
      editor.setEditable(false);
      const changes = countDocumentChanges(editor);
      const api = apiStub();

      const result = await createAnchoredCommentThread(
        editor,
        {
          docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          visibility: 'shared',
          body: 'Please check this.',
          selection,
        },
        api,
      );

      expect(result).toEqual({ ok: true, thread });
      expect(api.create).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { kind: 'text', quote: SELECTED, prefix: 'Before the ', suffix: ' and after.' },
        }),
      );
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
      expect(changes()).toBe(0);
    });
  });

  test('reports a queued comment as read-only and leaves the document unmarked', async () => {
    await withEditor((editor) => {
      registerPendingCommentAnchor('operation-read-only', editor, selectWords(editor));
      editor.setEditable(false);
      const changes = countDocumentChanges(editor);

      expect(attachPendingCommentAnchor('operation-read-only', THREAD_ID)).toBe('read-only');
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
      expect(attachPendingCommentAnchor('operation-read-only', THREAD_ID)).toBe('missing');
      expect(changes()).toBe(0);
    });
  });

  test('reports a queued comment as read-only after earlier text moved its passage', async () => {
    await withEditor((editor) => {
      registerPendingCommentAnchor('operation-moved', editor, selectWords(editor));
      editor.commands.insertContentAt(1, 'New start. ');
      editor.setEditable(false);
      const changes = countDocumentChanges(editor);

      expect(attachPendingCommentAnchor('operation-moved', THREAD_ID)).toBe('read-only');
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
      expect(changes()).toBe(0);
    });
  });

  test('does not re-place a context-lost thread', async () => {
    await withEditor((editor) => {
      selectWords(editor);
      editor.setEditable(false);
      const changes = countDocumentChanges(editor);

      expect(reattachCommentThread(editor, THREAD_ID)).toEqual({
        ok: false,
        reason: 'editor-read-only',
      });
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).toBeNull();
      expect(changes()).toBe(0);
    });
  });

  test('deletes the thread and leaves an existing mark in place', async () => {
    await withEditor(async (editor) => {
      selectWords(editor);
      editor.commands.setCommentThread(THREAD_ID);
      editor.setEditable(false);
      const changes = countDocumentChanges(editor);
      const api = apiStub();

      const result = await deleteAnchoredCommentThread(editor, THREAD_ID, api);

      expect(result).toEqual({ ok: true, threadId: THREAD_ID });
      expect(api.delete).toHaveBeenCalledWith(THREAD_ID);
      expect(findCommentThreadRange(editor.state.doc, THREAD_ID)).not.toBeNull();
      expect(changes()).toBe(0);
    });
  });
});
