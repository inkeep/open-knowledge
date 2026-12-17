import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import { brainKey, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import {
  act,
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { type ReactNode, useRef } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';

function freshScope() {
  const brainId = parseDeviceBrainId(FIXTURE_BRAIN_ID);
  if (brainId === undefined) throw new Error('Invalid fixture brain');
  return {
    backendId: crypto.randomUUID(),
    brainKey: brainKey({ host: 'device', brainId }),
    principalId: 'me',
    branch: 'main',
  };
}
let draftScope: ReturnType<typeof freshScope>;
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => draftScope }));
vi.mock('./comment-draft-repository', async (importOriginal) => {
  const repository = await importOriginal<typeof import('./comment-draft-repository')>();
  return { ...repository, updateCommentOutbox: vi.fn(repository.updateCommentOutbox) };
});

import { sharedExtensions } from '../editor/extensions/shared.ts';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  type CommentDraftSession,
  type CommentOutboxRecord,
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';
import {
  attachPendingCommentAnchor,
  captureCommentSelection,
  registerPendingCommentAnchor,
} from './v1-lifecycle';

function render(ui: ReactNode) {
  return renderComponent(ui, {
    wrapper: ({ children }) => (
      <I18nProvider i18n={i18n}>
        <CommentOutboxProvider>{children}</CommentOutboxProvider>
      </I18nProvider>
    ),
  });
}

const COPY_FAILED = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

async function newSession(): Promise<CommentDraftSession> {
  draftScope = freshScope();
  return openCommentDraftSession(draftScope);
}

const EARLIER_OPERATION = '00000000-0000-4000-8000-000000000001';
const LATER_OPERATION = '00000000-0000-4000-8000-000000000002';

async function queueReply(
  session: CommentDraftSession,
  id: string,
  body: string,
  operationId: string = crypto.randomUUID(),
) {
  const draft = await saveCommentDraft(
    session,
    {
      id,
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body, mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, id, draft.record.revision, {
    kind: 'reply',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  });
  return operationId;
}

async function queueAnchored(session: CommentDraftSession, id: string, body: string) {
  const draft = await saveCommentDraft(
    session,
    {
      id,
      kind: 'text',
      docId: 'doc',
      value: { body, mentions: [], visibility: 'shared' },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(
    session,
    id,
    draft.record.revision,
    {
      kind: 'create',
      operationId,
      clientCreatedAt: Date.now(),
      payload: {
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        target: { kind: 'text' },
        visibility: 'shared',
        body,
      },
    },
    { from: 1, to: 3, text: 'hi' },
  );
  return operationId;
}

function setRecord(
  session: CommentDraftSession,
  operationId: string,
  patch: Partial<CommentOutboxRecord>,
) {
  return updateCommentOutbox(session, operationId, (record) => ({
    ...record,
    attempts: 1,
    ...patch,
  }));
}

async function failedAndWaiting() {
  const session = await newSession();
  const failed = await queueReply(session, 'failed', 'the refused reply');
  const waiting = await queueReply(session, 'waiting', 'the waiting reply');
  await setRecord(session, failed, { status: 'failed', lastStatus: 404 });
  await setRecord(session, waiting, { status: 'unknown', lastStatus: 503 });
  return { session, failed, waiting };
}

function statuses(card: HTMLElement): HTMLElement[] {
  return within(card).getAllByRole('status');
}

function cardStatus(card: HTMLElement): HTMLElement {
  const [status] = statuses(card);
  if (status === undefined) throw new Error('the card has no status');
  return status;
}

function copyStatus(card: HTMLElement): HTMLElement {
  const [, status] = statuses(card);
  if (status === undefined) throw new Error('the card has no copy status');
  return status;
}

function clipboard(writeText: (text: string) => Promise<void>) {
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
}

const TEXT = 'Before the selected words and after.';

function editorWithPendingAnchor(operationId: string): Editor {
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: manager.parse(TEXT),
  });
  const from = TEXT.indexOf('selected words') + 1;
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, from + 14)),
  );
  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a selection.');
  registerPendingCommentAnchor(operationId, editor, selection);
  return editor;
}

function Panel() {
  const panel = useRef<HTMLElement>(null);
  return (
    <section ref={panel} tabIndex={-1} aria-label="Comments" data-testid="panel">
      <CommentOutboxStatus docId="doc" focusFallback={panel} />
    </section>
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});

const UNDO_WINDOW_MS = 10_000;

function timeTheUndoWindow() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
}

async function closeTheUndoWindow() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
  });
}

function undoButtonFor(operationId: string): HTMLElement {
  return within(screen.getByTestId(`comment-outbox-removed-${operationId}`)).getByRole('button', {
    name: 'Undo',
    description: 'Removed from this device.',
  });
}

test('a comment that could not be posted lets the person copy its text', async () => {
  const writeText = vi.fn(async () => {});
  clipboard(writeText);
  const { failed } = await failedAndWaiting();

  render(<CommentOutboxStatus docId="doc" />);

  const card = await screen.findByTestId(`comment-outbox-${failed}`);
  expect(cardStatus(card).textContent).toBe('Could not post this comment. Your text is kept here.');
  fireEvent.click(within(card).getByRole('button', { name: 'Copy text' }));

  await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('the refused reply'));
  await waitFor(() => expect(copyStatus(card).textContent).toBe('Copied'));
  expect(within(card).queryByRole('alert')).toBeNull();
});

test('removing a comment that could not be posted deletes only that record', async () => {
  const { session, failed, waiting } = await failedAndWaiting();

  render(<CommentOutboxStatus docId="doc" />);

  const card = await screen.findByTestId(`comment-outbox-${failed}`);
  fireEvent.click(within(card).getByRole('button', { name: 'Remove' }));

  await waitFor(async () =>
    expect(
      (await listCommentOutbox(session)).map((record) => record.operation.operationId),
    ).toEqual([waiting]),
  );
  await waitFor(() => expect(screen.queryByTestId(`comment-outbox-${failed}`)).toBeNull());
  expect(screen.getByText('the waiting reply')).toBeTruthy();
});

describe('Copy text', () => {
  test.each([
    ['could not be posted', { status: 'failed', lastStatus: 404 }, 'Remove'],
    ['may have been posted', { status: 'unknown', unconfirmed: 'read-back' }, 'Dismiss'],
    ['is still queued after a failure', { status: 'unknown', lastStatus: 503 }, 'Remove'],
    ['is paused', { status: 'blocked', lastStatus: 429 }, 'Remove'],
    ['stopped retrying', { status: 'unknown', parked: 'retries' }, 'Remove'],
    [
      'may have been posted and stopped being checked',
      { status: 'unknown', unconfirmed: 'read-back', parked: 'retries' },
      'Dismiss',
    ],
    [
      'may have been posted and is paused',
      { status: 'blocked', lastStatus: 500, unconfirmed: 'resend' },
      'Dismiss',
    ],
    [
      'may have been posted and will be sent again',
      { status: 'unknown', unconfirmed: 'resend' },
      'Dismiss',
    ],
    ['is not on the server', { status: 'unknown', parked: 'absent' }, 'Remove'],
  ] as const)(
    'is offered beside the action that deletes the text of a comment that %s',
    async (_name, patch, discard) => {
      const session = await newSession();
      const operationId = await queueReply(session, 'reply', 'kept text');
      await setRecord(session, operationId, patch);

      render(<CommentOutboxStatus docId="doc" />);

      const card = await screen.findByTestId(`comment-outbox-${operationId}`);
      expect(within(card).getByRole('button', { name: discard })).toBeTruthy();
      expect(within(card).getByRole('button', { name: 'Copy text' })).toBeTruthy();
    },
  );

  test('is offered beside Cancel on a comment queued while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(within(card).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Copy text' })).toBeTruthy();
  });

  test('says on the card when the clipboard refuses the text, and keeps the label', async () => {
    clipboard(async () => Promise.reject(new DOMException('Denied', 'NotAllowedError')));
    const { failed } = await failedAndWaiting();

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${failed}`);
    fireEvent.click(within(card).getByRole('button', { name: 'Copy text' }));

    await waitFor(() => expect(copyStatus(card).textContent).toMatch(COPY_FAILED));
    expect(cardStatus(card).textContent).toBe(
      'Could not post this comment. Your text is kept here.',
    );
    expect(within(card).getByRole('button', { name: 'Copy text' })).toBeTruthy();
  });

  test('says on the card when there is no clipboard to copy to', async () => {
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const { failed } = await failedAndWaiting();

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${failed}`);
    fireEvent.click(within(card).getByRole('button', { name: 'Copy text' }));

    await waitFor(() => expect(copyStatus(card).textContent).toMatch(COPY_FAILED));
  });

  test('returns from Copied to Copy text after a moment', async () => {
    clipboard(async () => {});
    const { failed } = await failedAndWaiting();

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${failed}`);
    fireEvent.click(within(card).getByRole('button', { name: 'Copy text' }));
    await waitFor(() => expect(copyStatus(card).textContent).toBe('Copied'));

    await waitFor(() => expect(copyStatus(card).textContent).toBe(''), { timeout: 3000 });
    expect(within(card).getByRole('button', { name: 'Copy text' })).toBeTruthy();
  });
});

async function confirmBehindTheCard(operationId: string, observedOnServer = false): Promise<void> {
  const scope = JSON.stringify([
    draftScope.backendId,
    draftScope.principalId,
    draftScope.brainKey,
    draftScope.branch,
  ]);
  const key = JSON.stringify([scope, operationId]);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ok-comment-drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      const store = tx.objectStore('outbox');
      const read = store.get(key);
      read.onsuccess = () =>
        observedOnServer
          ? store.delete(key)
          : store.put(
              { ...read.result, status: 'confirmed', threadId: 'thread', lastStatus: 200 },
              key,
            );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

test('Remove keeps a record that was confirmed after the card was drawn', async () => {
  const { session, failed } = await failedAndWaiting();

  render(<CommentOutboxStatus docId="doc" />);

  const card = await screen.findByTestId(`comment-outbox-${failed}`);
  const remove = within(card).getByRole('button', { name: 'Remove' });
  await confirmBehindTheCard(failed);
  expect(remove.isConnected).toBe(true);
  const updates = vi.mocked(updateCommentOutbox);
  updates.mockClear();
  fireEvent.click(remove);
  const discard = await vi.waitFor(() => {
    const index = updates.mock.calls.findIndex(([, operationId]) => operationId === failed);
    const result = updates.mock.results[index];
    if (result === undefined) throw new Error('Remove has not asked to update the record');
    return result;
  });
  expect(discard.type).toBe('return');
  await discard.value;

  await waitFor(async () =>
    expect(
      (await listCommentOutbox(session)).find((record) => record.operation.operationId === failed),
    ).toMatchObject({ status: 'confirmed', threadId: 'thread' }),
  );
});

describe('focus after a card is discarded', () => {
  test.each([
    ['Remove', 'the next card', 'earlier', { status: 'failed', lastStatus: 404 }],
    ['Remove', 'the previous card', 'later', { status: 'failed', lastStatus: 404 }],
    ['Dismiss', 'the next card', 'earlier', { status: 'unknown', unconfirmed: 'read-back' }],
    ['Dismiss', 'the previous card', 'later', { status: 'unknown', unconfirmed: 'read-back' }],
  ] as const)(
    '%s moves focus to Undo in the card place, then to %s first action once the undo window closes',
    async (action, _target, discarded, patch) => {
      timeTheUndoWindow();
      const session = await newSession();
      const earlier = await queueReply(session, 'earlier', 'earlier reply', EARLIER_OPERATION);
      const later = await queueReply(session, 'later', 'later reply', LATER_OPERATION);
      const [gone, kept] = discarded === 'earlier' ? [earlier, later] : [later, earlier];
      await setRecord(session, gone, patch);
      await setRecord(session, kept, { status: 'failed', lastStatus: 404 });

      render(<Panel />);

      await waitFor(() =>
        expect(
          screen.getAllByRole('article').map((card) => card.getAttribute('data-testid')),
        ).toEqual([`comment-outbox-${earlier}`, `comment-outbox-${later}`]),
      );
      const button = within(screen.getByTestId(`comment-outbox-${gone}`)).getByRole('button', {
        name: action,
      });
      button.focus();
      fireEvent.click(button);

      await waitFor(() => expect(document.activeElement).toBe(undoButtonFor(gone)));
      expect(
        screen.getAllByRole('article').map((card) => card.getAttribute('data-testid')),
      ).toEqual(
        discarded === 'earlier'
          ? [`comment-outbox-removed-${earlier}`, `comment-outbox-${later}`]
          : [`comment-outbox-${earlier}`, `comment-outbox-removed-${later}`],
      );
      await closeTheUndoWindow();

      const firstAction = within(screen.getByTestId(`comment-outbox-${kept}`)).getAllByRole(
        'button',
      )[0];
      await waitFor(() => expect(document.activeElement).toBe(firstAction));
      await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(1));
    },
  );

  test('moves focus to the panel when the undo window of the last card closes', async () => {
    timeTheUndoWindow();
    const session = await newSession();
    const only = await queueReply(session, 'only', 'only reply');
    await setRecord(session, only, { status: 'failed', lastStatus: 404 });

    render(<Panel />);

    const card = await screen.findByTestId(`comment-outbox-${only}`);
    const remove = within(card).getByRole('button', { name: 'Remove' });
    remove.focus();
    fireEvent.click(remove);

    await waitFor(() => expect(document.activeElement).toBe(undoButtonFor(only)));
    await closeTheUndoWindow();

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('panel')));
    expect(screen.queryByTestId(`comment-outbox-removed-${only}`)).toBeNull();
  });
});

describe('undoing a removal', () => {
  test('Remove deletes the comment from the device at once, and Undo in its place puts the same card back with focus on it', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'the only copy of this text');
    await setRecord(session, operationId, { status: 'failed', lastStatus: 404 });
    const [before] = await listCommentOutbox(session);

    render(<Panel />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const remove = within(card).getByRole('button', { name: 'Remove' });
    remove.focus();
    fireEvent.click(remove);

    await waitFor(() => expect(document.activeElement).toBe(undoButtonFor(operationId)));
    expect(await listCommentOutbox(session)).toEqual([]);
    expect(
      within(screen.getByTestId(`comment-outbox-removed-${operationId}`)).getByRole('status')
        .textContent,
    ).toBe('Removed from this device.');
    fireEvent.click(undoButtonFor(operationId));

    const restored = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(screen.getByText('the only copy of this text')).toBeTruthy();
    expect(await listCommentOutbox(session)).toEqual([before]);
    await waitFor(() =>
      expect(document.activeElement).toBe(within(restored).getAllByRole('button')[0]),
    );
    expect(screen.queryByTestId(`comment-outbox-removed-${operationId}`)).toBeNull();
  });

  test('undoing the removal of an anchored comment keeps its pending highlight, which the removal alone releases only once the undo window closes', async () => {
    timeTheUndoWindow();
    const session = await newSession();
    const kept = await queueAnchored(session, 'kept', 'kept comment');
    await setRecord(session, kept, { status: 'failed', lastStatus: 404 });
    const editor = editorWithPendingAnchor(kept);

    try {
      render(<CommentOutboxStatus docId="doc" />);
      const card = await screen.findByTestId(`comment-outbox-${kept}`);
      fireEvent.click(within(card).getByRole('button', { name: 'Remove' }));
      await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
      fireEvent.click(await waitFor(() => undoButtonFor(kept)));
      await screen.findByTestId(`comment-outbox-${kept}`);
      await closeTheUndoWindow();

      expect(attachPendingCommentAnchor(kept, 'thread-1')).toBe('marked');
      expect(findCommentThreadRange(editor.state.doc, 'thread-1')).not.toBeNull();
    } finally {
      editor.destroy();
    }
  });
});

describe('pending highlights of discarded comments', () => {
  test('dismissing an anchored comment that may have posted releases its pending highlight once the undo window closes', async () => {
    timeTheUndoWindow();
    const session = await newSession();
    const operationId = await queueAnchored(session, 'anchored', 'anchored comment');
    await setRecord(session, operationId, { status: 'unknown', unconfirmed: 'read-back' });
    const editor = editorWithPendingAnchor(operationId);

    try {
      render(<CommentOutboxStatus docId="doc" />);
      const card = await screen.findByTestId(`comment-outbox-${operationId}`);
      fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
      await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
      await closeTheUndoWindow();

      expect(attachPendingCommentAnchor(operationId, 'thread-1')).toBe('missing');
      expect(findCommentThreadRange(editor.state.doc, 'thread-1')).toBeNull();
    } finally {
      editor.destroy();
    }
  });

  test('cancelling an anchored comment queued while offline releases its pending highlight once the undo window closes', async () => {
    timeTheUndoWindow();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const session = await newSession();
    const operationId = await queueAnchored(session, 'anchored', 'anchored comment');
    const editor = editorWithPendingAnchor(operationId);

    try {
      render(<CommentOutboxStatus docId="doc" />);
      const card = await screen.findByTestId(`comment-outbox-${operationId}`);
      fireEvent.click(within(card).getByRole('button', { name: 'Cancel' }));
      await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
      await closeTheUndoWindow();

      expect(attachPendingCommentAnchor(operationId, 'thread-1')).toBe('missing');
      expect(findCommentThreadRange(editor.state.doc, 'thread-1')).toBeNull();
    } finally {
      editor.destroy();
    }
  });
});

describe('a comment that left the automatic retries', () => {
  test('says OpenKnowledge stopped trying, and Try again puts it back in the queue now', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, {
      status: 'unknown',
      parked: 'retries',
      nextAttemptAt: Date.now() + 3_600_000,
    });

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(cardStatus(card).textContent).toBe(
      'Could not post this comment after several tries, so OpenKnowledge stopped trying. Your text is kept here.',
    );
    const before = Date.now();
    fireEvent.click(within(card).getByRole('button', { name: 'Try again' }));

    await waitFor(async () => {
      const [record] = await listCommentOutbox(session);
      expect(record?.parked).toBeUndefined();
      expect(record?.nextAttemptAt).toBeLessThanOrEqual(Date.now());
      expect(record?.nextAttemptAt).toBeGreaterThanOrEqual(before);
    });
  });

  test('says a comment that may have posted stopped being checked, without claiming it was not posted', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, {
      status: 'unknown',
      unconfirmed: 'read-back',
      parked: 'retries',
    });

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(cardStatus(card).textContent).toBe(
      'Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped checking. Your text is kept here. Dismiss only removes this copy from this device.',
    );
    expect(within(card).getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Remove' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Try again' }));

    await waitFor(async () => {
      const [record] = await listCommentOutbox(session);
      expect(record?.parked).toBeUndefined();
      expect(record?.unconfirmed).toBe('read-back');
    });
  });

  test('says a comment is not on the server, and Post again sends it again', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'unknown', parked: 'absent' });

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(cardStatus(card).textContent).toBe(
      'Could not confirm that this comment was posted, and it is not on the server now. Your text is kept here.',
    );
    fireEvent.click(within(card).getByRole('button', { name: 'Post again' }));

    await waitFor(async () => {
      const [record] = await listCommentOutbox(session);
      expect(record?.parked).toBeUndefined();
      expect(record?.unconfirmed).toBeUndefined();
    });
  });
});

function PanelShowing({ threadIds }: { threadIds: readonly string[] }) {
  const panel = useRef<HTMLElement>(null);
  return (
    <section ref={panel} tabIndex={-1} aria-label="Comments" data-testid="panel">
      <CommentOutboxStatus docId="doc" threadIds={threadIds} focusFallback={panel} />
    </section>
  );
}

async function corruptQueuedRecord(operationId: string): Promise<void> {
  const scope = JSON.stringify([
    draftScope.backendId,
    draftScope.principalId,
    draftScope.brainKey,
    draftScope.branch,
  ]);
  const key = JSON.stringify([scope, operationId]);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ok-comment-drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      const store = tx.objectStore('outbox');
      const read = store.get(key);
      read.onsuccess = () =>
        store.put({ ...read.result, operation: { kind: 'from-a-newer-build' } }, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

describe('keyboard focus while a card changes under it', () => {
  test('Try again keeps focus on the card while it is sent, then returns it to Try again', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'unknown', lastStatus: 503 });

    render(<Panel />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const retry = within(card).getByRole('button', { name: 'Try again' });
    retry.focus();
    fireEvent.click(retry);
    await setRecord(session, operationId, { status: 'attempting' });

    await waitFor(() =>
      expect(within(card).queryByRole('button', { name: 'Try again' })).toBeNull(),
    );
    expect(document.activeElement).toBe(card);

    await setRecord(session, operationId, { status: 'unknown', lastStatus: 503 });

    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Try again' })),
    );
  });

  test.each([
    ['the next card', 'after'],
    ['the previous card', 'before'],
    ['the panel', 'none'],
  ] as const)('a card confirmed in the background hands focus to %s', async (_target, place) => {
    const session = await newSession();
    const confirmed = await queueReply(
      session,
      'confirmed',
      'confirmed reply',
      place === 'before' ? LATER_OPERATION : EARLIER_OPERATION,
    );
    await setRecord(session, confirmed, { status: 'unknown', lastStatus: 503 });
    const neighbour =
      place === 'none'
        ? null
        : await queueReply(
            session,
            'neighbour',
            'neighbour reply',
            place === 'before' ? EARLIER_OPERATION : LATER_OPERATION,
          );
    if (neighbour !== null)
      await setRecord(session, neighbour, { status: 'failed', lastStatus: 404 });

    render(<PanelShowing threadIds={['thread']} />);

    const card = await screen.findByTestId(`comment-outbox-${confirmed}`);
    if (neighbour !== null) await screen.findByTestId(`comment-outbox-${neighbour}`);
    within(card).getByRole('button', { name: 'Copy text' }).focus();
    await confirmBehindTheCard(confirmed, true);
    window.dispatchEvent(new Event('focus'));

    await waitFor(() => expect(screen.queryByTestId(`comment-outbox-${confirmed}`)).toBeNull());
    const expected =
      neighbour === null
        ? screen.getByTestId('panel')
        : within(screen.getByTestId(`comment-outbox-${neighbour}`)).getAllByRole('button')[0];
    await waitFor(() => expect(document.activeElement).toBe(expected));
  });
});

describe('the status of a card', () => {
  test('lives for the whole card, so the first state after sending is announced in place', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'attempting' });

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const region = cardStatus(card);
    expect(region.textContent).toBe('');

    await setRecord(session, operationId, { status: 'failed', lastStatus: 404 });

    await waitFor(() =>
      expect(region.textContent).toBe('Could not post this comment. Your text is kept here.'),
    );
    expect(cardStatus(card)).toBe(region);
  });

  test('announces a successful copy', async () => {
    clipboard(async () => {});
    const { failed } = await failedAndWaiting();

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${failed}`);
    fireEvent.click(within(card).getByRole('button', { name: 'Copy text' }));

    await waitFor(() =>
      expect(statuses(card).map((status) => status.textContent)).toEqual([
        'Could not post this comment. Your text is kept here.',
        'Copied',
      ]),
    );
  });
});

describe('an action this device cannot save', () => {
  test.each([
    ['Remove', { status: 'failed', lastStatus: 404 }],
    ['Try again', { status: 'unknown', lastStatus: 503 }],
  ] as const)(
    '%s says the change was not saved and the text is still here',
    async (action, patch) => {
      const session = await newSession();
      const operationId = await queueReply(session, 'reply', 'kept text');
      await setRecord(session, operationId, patch);
      const storage = indexedDB;

      render(<CommentOutboxStatus docId="doc" />);

      const card = await screen.findByTestId(`comment-outbox-${operationId}`);
      vi.stubGlobal('indexedDB', undefined);
      try {
        fireEvent.click(within(card).getByRole('button', { name: action }));
        expect((await screen.findByRole('alert')).textContent).toBe(
          'This device could not save that change to a queued comment, so its text is still here.',
        );
      } finally {
        vi.stubGlobal('indexedDB', storage);
      }
      expect(screen.getByText('kept text')).toBeTruthy();
    },
  );
});

test('a queued comment this build cannot read gets a card that says so and removes it', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const session = await newSession();
  const operationId = await queueReply(session, 'reply', 'kept text');
  await setRecord(session, operationId, { status: 'unknown', lastStatus: 503 });
  await corruptQueuedRecord(operationId);

  render(<Panel />);

  const card = await screen.findByTestId('comment-outbox-unreadable');
  expect(cardStatus(card).textContent).toBe(
    'This queued comment was saved by a different version of OpenKnowledge and cannot be shown here. Remove deletes it from this device.',
  );
  const remove = within(card).getByRole('button', { name: 'Remove' });
  remove.focus();
  fireEvent.click(remove);

  await waitFor(() => expect(screen.queryByTestId('comment-outbox-unreadable')).toBeNull());
  expect(await listCommentOutbox(session)).toEqual([]);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('panel')));
});

async function queueEdit(session: CommentDraftSession, id: string, body: string) {
  const draft = await saveCommentDraft(
    session,
    {
      id,
      kind: 'edit',
      docId: 'doc',
      threadId: 'thread',
      messageId: 'message',
      value: { body, mentions: [] },
    },
    null,
  );
  const operationId = crypto.randomUUID();
  await enqueueCommentOperation(session, id, draft.record.revision, {
    kind: 'edit',
    operationId,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    messageId: 'message',
    payload: { body },
  });
  return operationId;
}

describe('the words on a card match what OpenKnowledge does with it', () => {
  test.each([
    [
      'an edit the API refused',
      'edit',
      { status: 'failed', lastStatus: 404 },
      'Could not save this edit. Your text is kept here.',
      null,
    ],
    [
      'an edit that may have been saved',
      'edit',
      { status: 'unknown', unconfirmed: 'read-back' },
      'Could not confirm that this edit was saved. OpenKnowledge will check again. Dismiss only removes this copy from this device.',
      'Try again',
    ],
    [
      'an edit that left the retries without being saved',
      'edit',
      { status: 'unknown', parked: 'retries' },
      'Could not save this edit after several tries, so OpenKnowledge stopped trying. Your text is kept here.',
      'Try again',
    ],
    [
      'an edit whose check kept failing',
      'edit',
      { status: 'unknown', parked: 'retries', unconfirmed: 'read-back' },
      'Could not confirm that this edit was saved after several tries, so OpenKnowledge stopped checking. Your text is kept here. Dismiss only removes this copy from this device.',
      'Try again',
    ],
    [
      'an edit the check did not find',
      'edit',
      { status: 'unknown', parked: 'absent' },
      'Could not confirm that this edit was saved, and the comment does not show it now. Your text is kept here.',
      'Save again',
    ],
    [
      'a reply that will be sent again',
      'reply',
      { status: 'unknown', unconfirmed: 'resend' },
      'Could not confirm that this comment was posted. OpenKnowledge will send it again without posting it twice. Dismiss only removes this copy from this device.',
      'Try again',
    ],
    [
      'a reply sent again until the tries ran out',
      'reply',
      { status: 'unknown', parked: 'retries', unconfirmed: 'resend' },
      'Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped trying. Your text is kept here. Dismiss only removes this copy from this device.',
      'Try again',
    ],
    [
      'a reply the server asked to wait for',
      'reply',
      { status: 'blocked', lastStatus: 429 },
      'Queued to post',
      'Try again',
    ],
    [
      'a reply that needs a sign-in',
      'reply',
      { status: 'blocked', lastStatus: 401 },
      'Posting paused; access or connection needs attention.',
      'Try again',
    ],
    [
      'an edit the server asked to wait for',
      'edit',
      { status: 'blocked', lastStatus: 429 },
      'Queued to save',
      'Try again',
    ],
    [
      'an edit that needs a sign-in',
      'edit',
      { status: 'blocked', lastStatus: 401 },
      'Saving paused; access or connection needs attention.',
      'Try again',
    ],
  ] as const)('%s', async (_name, kind, patch, text, retry) => {
    const session = await newSession();
    const operationId =
      kind === 'edit'
        ? await queueEdit(session, 'edit', 'kept text')
        : await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, patch);

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(cardStatus(card).textContent).toBe(text);
    if (retry === null) expect(within(card).queryByRole('button', { name: /again/ })).toBeNull();
    else expect(within(card).getByRole('button', { name: retry })).toBeTruthy();
  });

  test.each([
    ['an edit', 'edit', 'Queued to save'],
    ['a reply', 'reply', 'Queued to post'],
  ] as const)('%s queued while offline says what it waits to do', async (_name, kind, text) => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const session = await newSession();
    const operationId =
      kind === 'edit'
        ? await queueEdit(session, 'edit', 'kept text')
        : await queueReply(session, 'reply', 'kept text');

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(cardStatus(card).textContent).toBe(text);
    expect(within(card).getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});

describe('focus the person moved away from a card', () => {
  test('is not pulled back into the panel when the card leaves in the background', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'unknown', lastStatus: 503 });

    render(<PanelShowing threadIds={['thread']} />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const copy = within(card).getByRole('button', { name: 'Copy text' });
    copy.focus();
    copy.blur();
    await Promise.resolve();
    expect(document.activeElement).toBe(document.body);
    await confirmBehindTheCard(operationId, true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    window.dispatchEvent(new Event('focus'));

    await vi.waitFor(() =>
      expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull(),
    );
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(document.activeElement).toBe(document.body);
  });

  test('is still restored after the window lost focus while the control stayed focused', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'unknown', lastStatus: 503 });

    render(<PanelShowing threadIds={['thread']} />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    const copy = within(card).getByRole('button', { name: 'Copy text' });
    copy.focus();
    copy.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    await Promise.resolve();
    expect(document.activeElement).toBe(copy);
    await confirmBehindTheCard(operationId, true);
    window.dispatchEvent(new Event('focus'));

    await waitFor(() => expect(screen.queryByTestId(`comment-outbox-${operationId}`)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('panel')));
  });
});

describe('the copy outcome on a card', () => {
  test('leaves the status once Copied resets', async () => {
    clipboard(async () => {});
    const { failed } = await failedAndWaiting();

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${failed}`);
    fireEvent.click(within(card).getByRole('button', { name: 'Copy text' }));
    await waitFor(() => expect(copyStatus(card).textContent).toBe('Copied'));
    expect(cardStatus(card).textContent).toBe(
      'Could not post this comment. Your text is kept here.',
    );

    await waitFor(() => expect(copyStatus(card).textContent).toBe(''), { timeout: 3000 });
    expect(cardStatus(card).textContent).toBe(
      'Could not post this comment. Your text is kept here.',
    );
    expect(within(card).getByRole('button', { name: 'Copy text' })).toBeTruthy();
  });
});

describe('the alerts above the cards', () => {
  test('the read alert goes away once storage can be read again', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'failed', lastStatus: 404 });
    const storage = indexedDB;
    vi.stubGlobal('indexedDB', undefined);

    try {
      render(<Panel />);
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Queued comments could not be read on this device.',
      );
    } finally {
      vi.stubGlobal('indexedDB', storage);
    }
    window.dispatchEvent(new Event('focus'));

    expect(await screen.findByTestId(`comment-outbox-${operationId}`)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  test('the read alert of one account is not shown for the next one', async () => {
    await newSession();
    const storage = indexedDB;
    vi.stubGlobal('indexedDB', undefined);
    const view = render(<Panel />);
    try {
      expect(await screen.findByRole('alert')).toBeTruthy();
    } finally {
      vi.stubGlobal('indexedDB', storage);
    }
    const next = await newSession();
    const operationId = await queueReply(next, 'reply', 'kept text');
    await setRecord(next, operationId, { status: 'failed', lastStatus: 404 });

    view.rerender(<Panel />);

    expect(screen.queryByRole('alert')).toBeNull();
    expect(await screen.findByTestId(`comment-outbox-${operationId}`)).toBeTruthy();
  });

  test('the write alert goes away once the record it describes changes', async () => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await setRecord(session, operationId, { status: 'failed', lastStatus: 404 });
    const storage = indexedDB;

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    vi.stubGlobal('indexedDB', undefined);
    try {
      fireEvent.click(within(card).getByRole('button', { name: 'Remove' }));
      expect(await screen.findByRole('alert')).toBeTruthy();
    } finally {
      vi.stubGlobal('indexedDB', storage);
    }

    await setRecord(session, operationId, { status: 'unknown', lastStatus: 503 });

    await waitFor(() => expect(cardStatus(card).textContent).toBe('Queued to post'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('names and descriptions for assistive technology', () => {
  test('a queued comment card is named by its author line and text, and its delete button by its status', async () => {
    const { failed } = await failedAndWaiting();

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByRole('article', {
      name: /^Reply doc You .*the refused reply$/,
    });
    expect(card.getAttribute('data-testid')).toBe(`comment-outbox-${failed}`);
    expect(
      within(card).getByRole('button', {
        name: 'Remove',
        description: 'Could not post this comment. Your text is kept here.',
      }),
    ).toBeTruthy();
  });

  test('an unreadable card is named by what it says, and Remove is described by it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'kept text');
    await corruptQueuedRecord(operationId);
    const sentence =
      'This queued comment was saved by a different version of OpenKnowledge and cannot be shown here. Remove deletes it from this device.';

    render(<CommentOutboxStatus docId="doc" />);

    const card = await screen.findByRole('article', { name: sentence });
    expect(
      within(card).getByRole('button', { name: 'Remove', description: sentence }),
    ).toBeTruthy();
  });
});

test('a fallback reply keeps its document and root context through Remove and Undo', async () => {
  const session = await newSession();
  const operationId = await queueReply(session, 'reply', 'Recoverable reply');
  await setRecord(session, operationId, { status: 'failed', lastStatus: 403 });
  render(
    <CommentOutboxStatus
      docId="doc"
      threads={[
        {
          brainId: FIXTURE_BRAIN_ID,
          id: 'thread',
          documentId: 'doc',
          path: 'notes/decisions.md',
          target: { kind: 'document' },
          visibility: 'shared',
          createdBy: { id: 'me', name: '', image: null, email: '' },
          actor: null,
          status: 'open',
          createdAt: new Date(1).toISOString(),
          updatedAt: null,
          passage: null,
          messages: [
            {
              brainId: FIXTURE_BRAIN_ID,
              documentId: 'doc',
              id: 'root',
              threadId: 'thread',
              createdBy: { id: 'other', name: '', image: null, email: '' },
              actor: null,
              resolvedDocuments: [],
              resolvedMentions: [],
              body: 'Published root',
              createdAt: new Date(1).toISOString(),
              updatedAt: null,
            },
          ],
        },
      ]}
    />,
  );
  const card = await screen.findByRole('article', {
    name: /Reply notes\/decisions\.md “Published root”.*Recoverable reply/,
  });
  fireEvent.click(within(card).getByRole('button', { name: 'Remove' }));
  const removed = await screen.findByRole('article', {
    name: 'Reply notes/decisions.md “Published root” Removed from this device.',
  });
  fireEvent.click(within(removed).getByRole('button', { name: 'Undo' }));
  expect(
    await screen.findByRole('article', {
      name: /Reply notes\/decisions\.md “Published root”.*Recoverable reply/,
    }),
  ).toBeTruthy();
  expect(await listCommentOutbox(session)).toHaveLength(1);
});

test.each([503, 401])(
  'a posted reply whose refresh returned %s can retry and dismiss without becoming unsent',
  async (lastStatus) => {
    const session = await newSession();
    const operationId = await queueReply(session, 'reply', 'Already posted reply');
    await setRecord(session, operationId, {
      status: 'confirmed',
      threadId: 'thread',
      lastStatus,
      parked: 'retries',
      attempts: 8,
      nextAttemptAt: Date.now() + 3_600_000,
    });
    render(<CommentOutboxStatus docId="doc" />);
    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(cardStatus(card).textContent).toBe(
      lastStatus === 401
        ? 'Your reply was posted. Sign in, then choose Try again to refresh this view. Your text is kept here. Dismiss only removes this copy from this device.'
        : 'Your reply was posted, but this view could not be refreshed. Your text is kept here. Dismiss only removes this copy from this device.',
    );
    expect(
      within(card).queryByRole('button', { name: /Restore to composer|Post again/ }),
    ).toBeNull();
    const before = Date.now();
    fireEvent.click(within(card).getByRole('button', { name: 'Try again' }));
    await waitFor(async () => {
      const [record] = await listCommentOutbox(session);
      expect(record).toMatchObject({
        status: 'confirmed',
        lastStatus: null,
        attempts: 0,
        threadId: 'thread',
        operation: { kind: 'reply', operationId, payload: { body: 'Already posted reply' } },
      });
      expect(record?.parked).toBeUndefined();
      expect(record?.nextAttemptAt).toBeGreaterThanOrEqual(before);
      expect(record?.nextAttemptAt).toBeLessThanOrEqual(Date.now());
    });
    await setRecord(session, operationId, { status: 'confirmed', parked: 'retries', attempts: 8 });
    const dismiss = await within(card).findByRole('button', { name: 'Dismiss' });
    expect(dismiss.getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.click(dismiss);
    await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(async () => {
      const [record] = await listCommentOutbox(session);
      expect(record).toMatchObject({
        status: 'confirmed',
        parked: 'retries',
        operation: { operationId },
      });
    });
  },
);
