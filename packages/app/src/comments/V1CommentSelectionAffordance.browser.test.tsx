import {
  type CommentMention,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { switchBrainScope } from '@/lib/brain-scope';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  expectScrollingFieldFillsItsBox,
  OVERFLOWING_COMMENT,
} from './comment-composer-geometry.test-helper';
import {
  flushCommentDrafts,
  installCommentDraftUnloadHandler,
  registerCommentDraftFlush,
} from './comment-draft-lifecycle';
import {
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';
import { useCommentDraft, useCommentDraftScope } from './use-comment-draft';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';

const fixture = vi.hoisted(() => ({
  workspaceId: '',
  drafts: new Map<string, Pick<ReturnType<typeof useCommentDraft>, 'ready' | 'error'>>(),
}));

vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: { id: 'comment-author' } }),
}));
vi.mock('@/lib/server-instance-store', () => ({
  useServerInstanceId: () => fixture.workspaceId,
}));
vi.mock('./use-mentionable-agents', () => ({ useMentionableAgents: () => [] }));
vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPeople: async () => [],
  loadMentionPages: async () => [],
}));

vi.mock('./use-comment-draft', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./use-comment-draft')>();
  return {
    ...actual,
    useCommentDraft: (options: Parameters<typeof actual.useCommentDraft>[0]) => {
      const draft = actual.useCommentDraft(options);
      fixture.drafts.set(options.id, draft);
      return draft;
    },
  };
});

const passage = 'Seeded before the desktop opened.';

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

beforeEach(() => {
  fixture.workspaceId = crypto.randomUUID();
  fixture.drafts.clear();
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
});

afterEach(resetLeaveRequestsForTests);

afterEach(async () => {
  try {
    await waitFor(() => {
      for (const [id, draft] of fixture.drafts) {
        if (draft.ready !== true) {
          throw new Error(`Comment draft ${id} is not ready`, { cause: draft.error });
        }
      }
    });
  } finally {
    cleanup();
    vi.restoreAllMocks();
    switchBrainScope({ brainPath: null });
  }
});

function selectedDocument({ paneWidthPx }: { paneWidthPx?: number } = {}) {
  const pane = document.createElement('div');
  const host = document.createElement('div');
  if (paneWidthPx !== undefined) {
    pane.classList.add(DOCUMENT_SCROLL_HOST_CLASS);
    pane.style.width = `${paneWidthPx}px`;
  }
  pane.appendChild(host);
  document.body.appendChild(pane);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit],
    content: `<p>${passage}</p>`,
  });
  onTestFinished(() => {
    editor.destroy();
    pane.remove();
  });
  renderWithI18n(
    <TooltipProvider>
      <V1CommentSelectionAffordance
        editor={editor}
        documentPath="selection-comment"
        docId="doc_01m7p56r9wf3jtg6dpvx1et013"
        shortcutEnabled
      />
    </TooltipProvider>,
  );
  editor.commands.setTextSelection({ from: 1, to: passage.length + 1 });
  editor.view.focus();
  expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)).toBe(
    passage,
  );
  expect(document.activeElement).toBe(editor.view.dom);
  return editor;
}

async function invokeComment() {
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
}

function holdFrames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const requestSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    const id = request(() => {});
    cancel(id);
    callbacks.set(id, callback);
    return id;
  });
  const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    if (!callbacks.delete(id)) cancel(id);
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    requestSpy.mockRestore();
    cancelSpy.mockRestore();
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const callback of pending) callback(performance.now());
  };
  onTestFinished(release);
  return { callbacks, release };
}

test('selection comment preserves the document while earlier recovery is pending', async () => {
  const editor = selectedDocument();
  const pending = Promise.withResolvers<void>();
  let entered = false;
  const unregister = registerCommentDraftFlush(() => {
    entered = true;
    return pending.promise;
  });
  onTestFinished(async () => {
    unregister();
    await act(async () => pending.resolve());
  });
  await invokeComment();
  expect(entered).toBe(true);
  expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
  await userEvent.keyboard('x');
  expect(editor.getText()).toBe(passage);
  unregister();
  await act(async () => pending.resolve());
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
});

test('selection comment preserves the document before deferred composer focus', async () => {
  const editor = selectedDocument();
  const frames = holdFrames();
  let witnessRan = false;
  requestAnimationFrame(() => {
    witnessRan = true;
  });
  await invokeComment();
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toBeVisible();
  const composer = screen.getByRole('textbox', { name: 'Add a comment' });
  expect(document.activeElement).not.toBe(composer);
  expect(witnessRan).toBe(false);
  await userEvent.keyboard('x');
  expect(editor.getText()).toBe(passage);
  await act(async () => frames.release());
  expect(witnessRan).toBe(true);
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
});

test('focused selection comment receives its text without changing the document', async () => {
  const editor = selectedDocument();
  await invokeComment();
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('Comment text');
  await expect.element(composer).toHaveTextContent('Comment text');
  expect(editor.getText()).toBe(passage);
  await flushCommentDrafts();
});

test('a long selection comment scrolls inside the full width of its box, clear of every control', async () => {
  selectedDocument();
  await invokeComment();
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.fill(composer, OVERFLOWING_COMMENT);
  const field = composer.element();
  await waitFor(() => expect(field.textContent).toContain('Line 24 of a comment'));
  expectScrollingFieldFillsItsBox(field, screen.getByTestId('comment-composer'));
  await flushCommentDrafts();
});

test.each(['local', 'Cloud'] as const)(
  'in a narrow editor pane every selection comment control stays inside the %s card',
  async (brain) => {
    if (brain === 'Cloud') {
      const cloudPage = markPageAsCloudWeb();
      onTestFinished(() => cloudPage.remove());
    }
    selectedDocument({ paneWidthPx: 316 });
    await invokeComment();
    await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
    const card = screen.getByTestId('comment-composer');
    await waitFor(() => expect(card.getBoundingClientRect().width).toBeLessThanOrEqual(300.5));
    const cardRect = card.getBoundingClientRect();
    const audienceControls =
      brain === 'Cloud'
        ? [
            screen.getByRole('radio', { name: 'Everyone' }),
            screen.getByRole('radio', { name: 'Only me' }),
          ]
        : [];
    const controls = [
      ...audienceControls,
      screen.getByRole('button', { name: 'Emoji' }),
      screen.getByRole('button', { name: 'Add Comment (Enter)' }),
    ];
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      expect({
        control: control.getAttribute('aria-label') ?? control.textContent,
        inside:
          rect.left >= cardRect.left - 0.5 &&
          rect.right <= cardRect.right + 0.5 &&
          rect.top >= cardRect.top - 0.5 &&
          rect.bottom <= cardRect.bottom + 0.5,
      }).toEqual({
        control: control.getAttribute('aria-label') ?? control.textContent,
        inside: true,
      });
    }
    await flushCommentDrafts();
  },
);

test('restored local selection drafts post privately with person names as plain text', async () => {
  const editor = selectedDocument();
  const { result } = renderHook(useCommentDraftScope);
  const scope = result.current;
  if (scope === null) throw new Error('The comment draft scope did not resolve');
  const session = await openCommentDraftSession(scope);
  const { from, to } = editor.state.selection;
  const body = 'Hi Jane and Plan';
  const file: CommentMention = { kind: 'file', target: 'notes/plan', start: 12, end: 16 };
  await saveCommentDraft(
    session,
    {
      id: JSON.stringify(['text', 'doc_01m7p56r9wf3jtg6dpvx1et013', from, to, passage]),
      kind: 'text',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      value: {
        body,
        mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 }, file],
        visibility: 'shared',
      },
    },
    null,
  );

  await invokeComment();
  const field = await screen.findByRole('textbox', { name: 'Add a comment' });
  await waitFor(() => expect(field.textContent).toBe(body));
  expect(field.querySelector('[data-comment-person]')).toBeNull();
  expect(field.querySelector('[data-comment-file]')?.textContent).toBe('Plan');
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      {
        displayDraft: { body, mentions: [file], visibility: 'private' },
        operation: {
          kind: 'create',
          payload: { visibility: 'private', body: serializeCommentDraft(body, [file]) },
        },
      },
    ]),
  );
});

test('unsent comment warns only until its local recovery write completes', async () => {
  const uninstall = installCommentDraftUnloadHandler();
  onTestFinished(uninstall);
  const { result } = renderHook(() =>
    useCommentDraft({
      id: 'recovery-control',
      kind: 'text',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    }),
  );
  await waitFor(() => expect(result.current.ready).toBe(true));
  const pending = new Event('beforeunload', { cancelable: true });
  act(() => {
    result.current.setValue({ body: 'Unsent comment', mentions: [] });
    window.dispatchEvent(pending);
  });
  expect(pending.defaultPrevented).toBe(true);
  await act(async () => result.current.flush());
  expect(result.current.value.body).toBe('Unsent comment');
  const saved = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(saved);
  expect(saved.defaultPrevented).toBe(false);
});

async function failedRecoveryDraft() {
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const request = put.call(this, value, key);
    if (this.transaction.db.name === 'ok-comment-drafts' && this.name === 'records') {
      this.transaction.abort();
    }
    return request;
  });
  const { result } = renderHook(() =>
    useCommentDraft({
      id: 'earlier-comment',
      kind: 'text',
      docId: 'earlier-document',
      initialValue: { body: '', mentions: [] },
    }),
  );
  await waitFor(() => expect(result.current.ready).toBe(true));
  act(() => result.current.setValue({ body: 'Unfinished earlier comment', mentions: [] }));
  await waitFor(() => expect(result.current.error).not.toBeNull());
  expect(result.current.dirty).toBe(true);
  const uninstall = installCommentDraftUnloadHandler();
  onTestFinished(uninstall);
  const pending = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(pending);
  expect(pending.defaultPrevented).toBe(true);
  return result;
}

test.each(['document', 'another control', 'destroyed document'] as const)(
  'canceling a selection comment preserves focus for %s',
  async (target) => {
    const editor = selectedDocument();
    const input = document.createElement('input');
    document.body.append(input);
    onTestFinished(() => input.remove());
    await failedRecoveryDraft();
    await invokeComment();
    const asked = await waitFor(() => {
      const [request] = currentLeaveRequests();
      if (request === undefined) throw new Error('no leave request');
      return request;
    });
    expect(asked.title).toBe("Couldn't save your unfinished comment");
    expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
    if (target === 'another control') input.focus();
    if (target === 'destroyed document') editor.destroy();
    await act(async () => {
      asked.stay.run();
    });
    const expectedFocus =
      target === 'document'
        ? editor.view.dom
        : target === 'another control'
          ? input
          : document.body;
    await waitFor(() => expect(document.activeElement).toBe(expectedFocus));
    expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
  },
);
