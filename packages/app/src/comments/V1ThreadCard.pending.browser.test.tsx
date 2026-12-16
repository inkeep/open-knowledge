import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { drainIndexedDbAfterEachTest } from './comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import {
  type CommentOperation,
  type CommentThread,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  apply: vi.fn(),
  readMessages: vi.fn(),
  refresh: vi.fn(),
  outboxReads: null as Promise<void> | null,
}));
vi.mock('./comment-draft-repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./comment-draft-repository')>();
  return {
    ...actual,
    listCommentOutboxEntries: async (
      ...args: Parameters<typeof actual.listCommentOutboxEntries>
    ) => {
      const entries = await actual.listCommentOutboxEntries(...args);
      await fixture.outboxReads;
      return entries;
    },
  };
});
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set<string>(),
    getThread: () => null,
    subscribe: () => () => {},
    refreshThreads: async () => [],
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: { id: 'principal-me' } }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  applyCommentOperation: fixture.apply,
  readCommentThreadMessages: fixture.readMessages,
}));
vi.mock('./v1-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-store')>()),
  currentCommentsScope: (docId: string | null) => ({ workspaceId: null, docId }),
  getLoadedCommentsScopes: (workspaceId: string | null) => [
    { workspaceId, docId: 'doc_01m7p56r9wf3jtg6dpvx1et013' },
  ],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: fixture.refresh,
}));
vi.mock('./v1-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-lifecycle')>()),
  attachPendingCommentAnchor: () => false,
  releasePendingCommentAnchor: () => {},
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { pageBrainKey } from '@/lib/storage-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';
import { resolveCommentDraftBackendId } from './comment-draft-scope';
import { V1ThreadCard } from './V1ThreadCard';

drainIndexedDbAfterEachTest();

const ME = 'principal-me';
let brain = '';

const listed = {
  thread: null as CommentThread | null,
  panelThreads: null as readonly CommentThread[] | null,
  listeners: new Set<() => void>(),
};

function showListed(next: CommentThread): void {
  act(() => {
    listed.thread = next;
    for (const listener of listed.listeners) listener();
  });
}

function message(messageId: string, body: string, createdAt: number) {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    id: messageId,
    threadId: 'thread-1',
    createdBy: { userId: ME, name: '', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  };
}

function thread(messages: CommentThread['messages']): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    target: { kind: 'document' },
    visibility: 'private',
    createdBy: { userId: ME, name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages,
  };
}

function ListedThread({ withPanel }: { withPanel: boolean }) {
  const current = useSyncExternalStore(
    (listener) => {
      listed.listeners.add(listener);
      return () => listed.listeners.delete(listener);
    },
    () => listed.thread,
  );
  if (current === null) return null;
  return (
    <>
      {withPanel && (
        <CommentOutboxStatus
          docId="doc_01m7p56r9wf3jtg6dpvx1et013"
          threads={listed.panelThreads ?? [current]}
          threadIds={[current.id]}
          threadsDrawnInPlace={[current]}
        />
      )}
      <V1ThreadCard
        thread={current}
        anchorState="attached"
        anchorText={null}
        principalId={ME}
        active
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={async () => ({ kind: 'applied' as const })}
        onStatus={async () => ({ kind: 'applied' as const })}
        onDeleteThread={async () => ({ kind: 'applied' as const })}
      />
    </>
  );
}

function renderThread({ coordinator = true, withPanel = false } = {}) {
  return renderWithI18n(
    <CommentOutboxProvider>
      <TooltipProvider>
        {coordinator && <CommentOutboxCoordinator />}
        <ListedThread withPanel={withPanel} />
      </TooltipProvider>
    </CommentOutboxProvider>,
  );
}

function messageList(): HTMLElement {
  return within(screen.getByTestId('comment-thread-thread-1')).getByRole('list');
}

function lastMessage(): HTMLElement {
  const items = within(messageList()).getAllByRole('listitem');
  const last = items.at(-1);
  if (last === undefined) throw new Error('the thread shows no messages');
  return last;
}

function timesDrawn(text: string, root: HTMLElement = document.body): number {
  return (root.textContent ?? '').split(text).length - 1;
}

function timesShown(text: string): number {
  return document.body.innerText.split(text).length - 1;
}

function watchTimesShown(text: string): () => number[] {
  return watchCount(() => timesShown(text));
}

function watchCount(count: () => number): () => number[] {
  const counts: number[] = [count()];
  const observer = new MutationObserver(() => counts.push(count()));
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  onTestFinished(() => observer.disconnect());
  return () => {
    observer.disconnect();
    return counts;
  };
}

function session() {
  return openCommentDraftSession({
    backendId: resolveCommentDraftBackendId(),
    brainKey: pageBrainKey() ?? expect.unreachable('the page shows a brain'),
    principalId: ME,
    branch: 'main',
  });
}

function ready(threads: readonly CommentThread[]): CommentsSnapshot {
  return { status: 'ready', threads, refreshing: false, failure: null };
}

function holdReads(): { readonly settle: (snapshot: CommentsSnapshot) => void } {
  const held: Array<(snapshot: CommentsSnapshot) => void> = [];
  fixture.refresh.mockImplementation(
    () => new Promise<CommentsSnapshot>((resolve) => held.push(resolve)),
  );
  onTestFinished(() => {
    for (const resolve of held.splice(0)) resolve(ready([]));
  });
  return {
    settle: (snapshot) => {
      for (const resolve of held.splice(0)) resolve(snapshot);
    },
  };
}

function holdAnswer(): { readonly answer: (current: CommentThread) => void } {
  const answer = Promise.withResolvers<unknown>();
  fixture.apply.mockReturnValue(answer.promise);
  onTestFinished(() => answer.resolve({ ok: false, reason: 'unreachable', status: null }));
  return {
    answer: (current) => answer.resolve({ ok: true, value: { state: 'applied', thread: current } }),
  };
}

async function queue(operation: CommentOperation, kind: 'reply' | 'edit'): Promise<string> {
  const draftId = `${kind}-${operation.operationId}`;
  const opened = await session();
  const draft = await saveCommentDraft(
    opened,
    {
      id: draftId,
      kind,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      threadId: 'thread-1',
      ...(operation.kind === 'edit' ? { messageId: operation.messageId } : {}),
      value: { body: operation.payload.body, mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(opened, draftId, draft.record.revision, operation);
  return operation.operationId;
}

function holdOutboxReads(): { readonly release: () => void } {
  const held = Promise.withResolvers<void>();
  fixture.outboxReads = held.promise;
  onTestFinished(() => {
    fixture.outboxReads = null;
    held.resolve();
  });
  return {
    release: () => {
      fixture.outboxReads = null;
      held.resolve();
    },
  };
}

async function storeWithoutReplacing(
  besideOperationId: string,
  operation: CommentOperation,
): Promise<void> {
  const opened = await session();
  const beside = (await listCommentOutbox(opened)).find(
    (record) => record.operation.operationId === besideOperationId,
  );
  if (beside === undefined) throw new Error('the earlier edit is not queued');
  const scopeKey = JSON.stringify([
    opened.scope.backendId,
    opened.scope.principalId,
    opened.scope.brainKey,
    opened.scope.branch ?? null,
  ]);
  const stored = {
    ...beside,
    operation,
    draftId: `edit-${operation.operationId}`,
    displayDraft: { body: operation.payload.body, mentions: [] },
  };
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('outbox', 'readwrite');
      tx.objectStore('outbox').add(stored, JSON.stringify([scopeKey, operation.operationId]));
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

async function settleAs(operationId: string, settled: Record<string, unknown>): Promise<void> {
  await updateCommentOutbox(await session(), operationId, (record) => ({
    ...record,
    ...settled,
    lastStatus: null,
  }));
}

function reply(body: string): CommentOperation {
  return {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread-1',
    payload: { body },
  };
}

function edit(
  body: string,
  messageId = 'message-root',
  clientCreatedAt = Date.now(),
): CommentOperation {
  return {
    kind: 'edit',
    operationId: crypto.randomUUID(),
    clientCreatedAt,
    threadId: 'thread-1',
    messageId,
    payload: { body },
  };
}

beforeEach(() => {
  fixture.apply.mockReset();
  fixture.readMessages.mockReset();
  fixture.refresh.mockReset();
  brain = crypto.randomUUID();
  setBrowserBrainId(brain);
  listed.thread = thread([message('message-root', 'Ship it on Friday.', 1000)]);
  listed.panelThreads = null;
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

test('a reply is shown once, from the Reply click through sending until the list shows it as the last message', async () => {
  const text = 'Thursday works better for the team.';
  const reads = holdReads();
  const server = holdAnswer();
  renderThread();

  await userEvent.fill(screen.getByRole('textbox', { name: 'Reply' }), text);
  await waitFor(() => expect(timesShown(text)).toBe(1));
  const shown = watchTimesShown(text);
  await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
  await waitFor(() => expect(fixture.apply).toHaveBeenCalled());
  await waitFor(() => expect(timesDrawn(text, messageList())).toBe(1));
  expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toBe('');
  const [operation] = fixture.apply.mock.calls[0] as [CommentOperation];

  expect(lastMessage().textContent).toContain(text);
  expect(within(lastMessage()).getByText('Sending')).toBeTruthy();
  expect(lastMessage()).toHaveAccessibleName(
    /^You \S.* Sending Thursday works better for the team\.$/,
  );

  const listedWithReply = thread([
    message('message-root', 'Ship it on Friday.', 1000),
    message(resourceIdFromUuid('commentMessage', operation.operationId), text, 2000),
  ]);
  server.answer(listedWithReply);
  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  await waitFor(async () =>
    expect(await listCommentOutbox(await session())).toMatchObject([{ status: 'confirmed' }]),
  );
  expect(lastMessage().textContent).toContain(text);
  expect(within(lastMessage()).getByText('Sending')).toBeTruthy();

  showListed(listedWithReply);
  expect(lastMessage().textContent).toContain(text);
  expect(within(messageList()).queryByText('Sending')).toBeNull();

  reads.settle(ready([listedWithReply]));
  await waitFor(async () => expect(await listCommentOutbox(await session())).toEqual([]));
  expect(lastMessage().textContent).toContain(text);
  expect(new Set(shown())).toEqual(new Set([1]));
});

test('an edit is shown once, from the Save click through saving until the list shows it as the message’s text', async () => {
  const text = 'Ship it on Thursday.';
  const reads = holdReads();
  const server = holdAnswer();
  renderThread();

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Ship it on Friday.'));
  await userEvent.fill(field, text);
  await waitFor(() => expect(timesShown(text)).toBe(1));
  const shown = watchTimesShown(text);
  const replaced = watchTimesShown('Ship it on Friday.');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(fixture.apply).toHaveBeenCalled());
  await waitFor(() => expect(timesDrawn(text, messageList())).toBe(1));
  expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull();

  const root = lastMessage();
  expect(within(messageList()).getAllByRole('listitem')).toHaveLength(1);
  expect(root.textContent).toContain(text);
  expect(within(root).getByText('Saving')).toBeTruthy();

  const listedWithEdit = thread([
    { ...message('message-root', text, 1000), updatedAt: new Date(3000).toISOString() },
  ]);
  server.answer(listedWithEdit);
  await waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
  await waitFor(async () =>
    expect(await listCommentOutbox(await session())).toMatchObject([{ status: 'confirmed' }]),
  );
  expect(lastMessage().textContent).toContain(text);

  showListed(listedWithEdit);
  await waitFor(() => expect(within(lastMessage()).queryByText('Saving')).toBeNull());
  expect(within(lastMessage()).getByText('Edited')).toBeTruthy();

  reads.settle(ready([listedWithEdit]));
  await waitFor(async () => expect(await listCommentOutbox(await session())).toEqual([]));
  expect(lastMessage().textContent).toContain(text);
  expect(new Set(shown())).toEqual(new Set([1]));
  expect(new Set(replaced())).toEqual(new Set([0]));
});

test('a reply handed from the composer leaves the thread once its record is gone from this device', async () => {
  const text = 'Removed in another window.';
  renderThread({ coordinator: false });

  await userEvent.fill(screen.getByRole('textbox', { name: 'Reply' }), text);
  await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
  await waitFor(() => expect(timesDrawn(text, messageList())).toBe(1));
  const [record] = await listCommentOutbox(await session());
  if (record === undefined) throw new Error('the reply was not queued');

  await updateCommentOutbox(await session(), record.operation.operationId, () => null);

  await waitFor(() => expect(timesDrawn(text)).toBe(0));
  expect(within(messageList()).getAllByRole('listitem')).toHaveLength(1);
});

test('a pending reply and edit of a thread on screen are drawn in the thread and not again in the panel', async () => {
  const replyId = await queue(reply('A reply still sending.'), 'reply');
  const editId = await queue(edit('Ship it next week.'), 'edit');
  renderThread({ coordinator: false, withPanel: true });

  await waitFor(() => expect(timesDrawn('Ship it next week.', messageList())).toBe(1));
  expect(timesDrawn('A reply still sending.', messageList())).toBe(1);
  expect(timesDrawn('A reply still sending.')).toBe(1);
  expect(timesDrawn('Ship it next week.')).toBe(1);
  expect(timesDrawn('Ship it on Friday.')).toBe(0);
  expect(screen.getByTestId(`comment-outbox-${replyId}`)).toBe(lastMessage());
  expect(screen.getByTestId(`comment-outbox-${editId}`).closest('li')).toBe(
    within(messageList()).getAllByRole('listitem')[0],
  );
});

test.each([
  {
    state: 'could not be posted',
    settled: { status: 'failed', attempts: 1 },
    status: 'Could not post this comment. Your text is kept here.',
    controls: ['Copy text', 'Remove'],
  },
  {
    state: 'stopped retrying',
    settled: { status: 'unknown', parked: 'retries', unconfirmed: 'resend', attempts: 8 },
    status: 'Could not confirm that this comment was posted after several tries',
    controls: ['Try again', 'Copy text', 'Dismiss'],
  },
] as const)(
  'a reply that $state keeps its status and controls on its message in the thread',
  async ({ settled, status, controls }) => {
    const operationId = await queue(reply('Kept for later.'), 'reply');
    await settleAs(operationId, settled);
    renderThread({ coordinator: false });

    const item = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(item).toBe(lastMessage());
    expect(item).toHaveAccessibleName(/^You .*Kept for later\.$/);
    expect(item.textContent).toContain('Kept for later.');
    expect(item.textContent).toContain(status);
    for (const name of controls) expect(within(item).getByRole('button', { name })).toBeTruthy();
    expect(within(item).getAllByRole('button')).toHaveLength(controls.length);
    expect(within(item).queryByText('Sending')).toBeNull();
  },
);

test('removing a reply that could not be posted leaves an undo in its place that brings it back', async () => {
  const operationId = await queue(reply('Kept for later.'), 'reply');
  await settleAs(operationId, { status: 'failed', attempts: 1 });
  renderThread({ coordinator: false });

  const item = await screen.findByTestId(`comment-outbox-${operationId}`);
  await userEvent.click(within(item).getByRole('button', { name: 'Remove' }));

  const removed = await screen.findByTestId(`comment-outbox-removed-${operationId}`);
  expect(removed).toBe(lastMessage());
  expect(removed).toHaveAccessibleName('Removed from this device.');
  expect(timesDrawn('Kept for later.')).toBe(0);
  await waitFor(async () => expect(await listCommentOutbox(await session())).toEqual([]));
  await userEvent.click(within(removed).getByRole('button', { name: 'Undo' }));

  const restored = await screen.findByTestId(`comment-outbox-${operationId}`);
  expect(restored).toBe(lastMessage());
  expect(restored.textContent).toContain('Kept for later.');
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(restored).getByRole('button', { name: 'Copy text' }),
    ),
  );
});

test('an edit that could not be saved keeps its text and controls on the message, and Remove shows the listed text with an undo', async () => {
  const operationId = await queue(edit('Ship it on Thursday.'), 'edit');
  await settleAs(operationId, { status: 'failed', attempts: 1 });
  renderThread({ coordinator: false });

  const status = await screen.findByTestId(`comment-outbox-${operationId}`);
  const root = lastMessage();
  expect(root.contains(status)).toBe(true);
  expect(root).toHaveAccessibleName(/^You .*Ship it on Thursday\.$/);
  expect(timesDrawn('Ship it on Thursday.', root)).toBe(1);
  expect(timesDrawn('Ship it on Friday.')).toBe(0);
  expect(root.textContent).toContain('Could not save this edit. Your text is kept here.');
  expect(within(root).queryByText('Saving')).toBeNull();

  await userEvent.click(within(root).getByRole('button', { name: 'Remove' }));

  const removed = await screen.findByTestId(`comment-outbox-removed-${operationId}`);
  expect(lastMessage().contains(removed)).toBe(true);
  expect(timesDrawn('Ship it on Friday.', lastMessage())).toBe(1);
  expect(timesDrawn('Ship it on Thursday.')).toBe(0);
  await userEvent.click(within(removed).getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(timesDrawn('Ship it on Thursday.', lastMessage())).toBe(1));
  expect(timesDrawn('Ship it on Friday.')).toBe(0);
});

test('an edit refused because someone else wrote the message says it was not saved, that only its author can change it, and that its text is kept', async () => {
  const operationId = await queue(edit('Ship it on Thursday.'), 'edit');
  await settleAs(operationId, { status: 'failed', attempts: 1, lastRefusal: 'not-author' });
  renderThread({ coordinator: false });

  const status = await screen.findByTestId(`comment-outbox-${operationId}`);
  const root = lastMessage();
  expect(root.contains(status)).toBe(true);
  expect(timesDrawn('Ship it on Thursday.', root)).toBe(1);
  expect(status.textContent).toContain(
    'Could not save this edit: only the person who wrote this comment can change it. Your text is kept here.',
  );
  expect(root.textContent).not.toContain('Could not save this edit. Your text is kept here.');
  expect(within(root).getByRole('button', { name: 'Remove' })).toBeTruthy();
});

test('a thread whose queued comments cannot be read says so once and draws its reply once storage recovers', async () => {
  const operationId = await queue(reply('kept thread reply'), 'reply');
  const storage = indexedDB;
  vi.stubGlobal('indexedDB', undefined);
  try {
    renderThread({ coordinator: false });
    const unreadable = 'Queued comments could not be read on this device.';
    await waitFor(() =>
      expect(
        screen.getAllByRole('alert').filter((alert) => alert.textContent === unreadable),
      ).toHaveLength(1),
    );
  } finally {
    vi.stubGlobal('indexedDB', storage);
  }
  window.dispatchEvent(new Event('focus'));
  expect(await screen.findByTestId(`comment-outbox-${operationId}`)).toBe(lastMessage());
  await waitFor(() =>
    expect(screen.queryByText('Queued comments could not be read on this device.')).toBeNull(),
  );
});

test.each([
  { state: 'is still saving', settled: null, mark: 'Saving' },
  { state: 'could not be saved', settled: { status: 'failed', attempts: 1 }, mark: null },
] as const)(
  'Edit on a message whose edit $state starts from that edit’s text, and saving replaces it',
  async ({ settled, mark }) => {
    const first = await queue(edit('Ship it on Thursday.'), 'edit');
    if (settled !== null) await settleAs(first, settled);
    renderThread({ coordinator: false });
    await waitFor(() => expect(timesDrawn('Ship it on Thursday.', lastMessage())).toBe(1));
    if (mark !== null) expect(within(lastMessage()).getByText(mark)).toBeTruthy();

    await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Edit message' }));
    const field = screen.getByRole('textbox', { name: 'Edit message' });
    await waitFor(() => expect(field.textContent).toBe('Ship it on Thursday.'));
    await userEvent.fill(field, 'Ship it on Wednesday.');
    const replacedShown = watchCount(
      () => document.querySelectorAll(`[data-testid="comment-outbox-${first}"]`).length,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(async () =>
      expect(
        (await listCommentOutbox(await session())).map((record) => record.operation.payload.body),
      ).toEqual(['Ship it on Wednesday.']),
    );
    await waitFor(() => expect(timesDrawn('Ship it on Wednesday.', lastMessage())).toBe(1));
    expect(timesShown('Ship it on Thursday.')).toBe(0);
    expect(timesShown('Ship it on Friday.')).toBe(0);
    expect(new Set(replacedShown())).toEqual(new Set([0]));
    expect(document.activeElement).toBe(
      within(lastMessage()).getByRole('button', { name: 'Edit message' }),
    );
    expect(screen.queryByRole('tooltip')).toBeNull();
  },
);

test.each([
  { state: 'is still saving', settled: null },
  { state: 'could not be saved', settled: { status: 'failed', attempts: 1 } },
] as const)(
  'an edit that $state of a message the thread no longer shows is drawn once, by the panel',
  async ({ settled }) => {
    const withReply = thread([
      message('message-root', 'Ship it on Friday.', 1000),
      message('message-2', 'Old second thought.', 2000),
    ]);
    listed.thread = thread([message('message-root', 'Ship it on Friday.', 1000)]);
    listed.panelThreads = [withReply];
    const operationId = await queue(edit('New second thought.', 'message-2'), 'edit');
    if (settled !== null) await settleAs(operationId, settled);
    renderThread({ coordinator: false, withPanel: true });

    const card = await screen.findByTestId(`comment-outbox-${operationId}`);
    expect(screen.getByTestId('comment-thread-thread-1').contains(card)).toBe(false);
    expect(timesShown('New second thought.')).toBe(1);
    if (settled !== null) expect(within(card).getByRole('button', { name: 'Remove' })).toBeTruthy();
  },
);

test('a change to a reply in the thread that this device cannot save raises the alert in that thread', async () => {
  const operationId = await queue(reply('Kept for later.'), 'reply');
  await settleAs(operationId, { status: 'failed', attempts: 1 });
  renderThread({ coordinator: false });
  const item = await screen.findByTestId(`comment-outbox-${operationId}`);
  const storage = indexedDB;
  vi.stubGlobal('indexedDB', undefined);
  try {
    await userEvent.click(within(item).getByRole('button', { name: 'Remove' }));
    const alert =
      'This device could not save that change to a queued comment, so its text is still here.';
    await waitFor(() =>
      expect(
        within(screen.getByTestId('comment-thread-thread-1'))
          .getAllByRole('alert')
          .map((element) => element.textContent),
      ).toContain(alert),
    );
  } finally {
    vi.stubGlobal('indexedDB', storage);
  }
  expect(timesShown('Kept for later.')).toBe(1);
});

test('a person mentioned in a reply keeps the same chip when the list takes over from the pending reply', async () => {
  const person = 'usr_alexmorgan01';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ candidates: [], people: [], peopleComplete: false })),
  );
  onTestFinished(() => vi.unstubAllGlobals());
  const draft = { body: 'Alex, can you check?', mentions: [{ userId: person, start: 0, end: 4 }] };
  const operation: CommentOperation = {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread-1',
    payload: { body: serializeCommentDraft(draft.body, draft.mentions) },
  };
  const opened = await session();
  const saved = await saveCommentDraft(
    opened,
    {
      id: 'reply-mention',
      kind: 'reply',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      threadId: 'thread-1',
      value: draft,
    },
    null,
  );
  await enqueueCommentOperation(opened, 'reply-mention', saved.record.revision, operation);
  renderThread({ coordinator: false });

  const chip = () =>
    lastMessage().querySelector<HTMLElement>(`[data-user-mention][data-user-id="${person}"]`);
  await waitFor(() => expect(chip()).not.toBeNull());
  const pending = chip();
  const before = [pending?.className, pending?.dataset.deactivated, pending?.textContent];

  showListed(
    thread([
      message('message-root', 'Ship it on Friday.', 1000),
      {
        ...message(
          resourceIdFromUuid('commentMessage', operation.operationId),
          operation.payload.body,
          2000,
        ),
        resolvedMentions: [{ userId: person, name: 'Alex', image: null, email: '' }],
      },
    ]),
  );

  await waitFor(() => expect(chip()).not.toBe(pending));
  const listedChip = chip();
  expect([listedChip?.className, listedChip?.dataset.deactivated, listedChip?.textContent]).toEqual(
    before,
  );
});

async function liveEditsOfRoot(): Promise<string[]> {
  return (await listCommentOutbox(await session()))
    .filter(({ operation }) => operation.kind === 'edit' && operation.messageId === 'message-root')
    .map(({ operation }) => operation.payload.body);
}

const EARLIER_EDIT_SENDING =
  'Your earlier edit of this message is still saving. You can save once it finishes.';

test('Save on a message whose edit is being sent says why it waits and saves once the send settles, so the message never holds two edits', async () => {
  holdReads();
  const server = holdAnswer();
  fixture.readMessages.mockImplementation(async () => ({
    ok: true,
    value: {
      id: 'thread-1',
      messages: [{ id: 'message-root', body: 'Ship it on Wednesday.' }],
    },
  }));
  renderThread();

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  await userEvent.fill(
    screen.getByRole('textbox', { name: 'Edit message' }),
    'Ship it on Thursday.',
  );
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(1));
  expect(await listCommentOutbox(await session())).toMatchObject([{ status: 'attempting' }]);

  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Ship it on Thursday.'));
  await userEvent.fill(field, 'Ship it on Wednesday.');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save.getAttribute('aria-disabled')).toBe('true');
  expect(save).toHaveAccessibleDescription(EARLIER_EDIT_SENDING);
  expect(screen.queryByRole('alert')).toBeNull();
  await userEvent.keyboard('{Enter}');

  const refusal = await screen.findByRole('alert');
  expect(refusal.textContent).toBe(EARLIER_EDIT_SENDING);
  expect(refusal.closest('[aria-busy="true"]')).toBeNull();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByRole('alert')).not.toBe(refusal));
  expect(screen.getByRole('alert').textContent).toBe(EARLIER_EDIT_SENDING);
  expect(screen.getByRole('textbox', { name: 'Edit message' }).textContent).toBe(
    'Ship it on Wednesday.',
  );
  expect(await liveEditsOfRoot()).toEqual(['Ship it on Thursday.']);

  server.answer(
    thread([
      {
        ...message('message-root', 'Ship it on Thursday.', 1000),
        updatedAt: new Date(3000).toISOString(),
      },
    ]),
  );
  await waitFor(async () =>
    expect(await listCommentOutbox(await session())).toMatchObject([{ status: 'confirmed' }]),
  );
  expect(await liveEditsOfRoot()).toEqual(['Ship it on Thursday.']);
  await waitFor(() => expect(save.getAttribute('aria-disabled')).toBeNull());
  expect(save).toHaveProperty('disabled', false);
  expect(screen.queryByText(EARLIER_EDIT_SENDING)).toBeNull();
  expect(
    screen.queryByText('Check the latest message before saving your changes again.'),
  ).toBeNull();
  await userEvent.click(save);

  await waitFor(async () => expect(await liveEditsOfRoot()).toEqual(['Ship it on Wednesday.']));
  await waitFor(() => expect(timesShown('Ship it on Wednesday.')).toBe(1));
  expect(timesShown('Ship it on Thursday.')).toBe(0);
});

test('reopening the editor while the earlier edit is still saving shows that it waits without raising the refused Save’s alert again', async () => {
  holdReads();
  holdAnswer();
  renderThread();

  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  await userEvent.fill(
    screen.getByRole('textbox', { name: 'Edit message' }),
    'Ship it on Thursday.',
  );
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(fixture.apply).toHaveBeenCalledTimes(1));

  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Ship it on Thursday.'));
  await userEvent.fill(field, 'Ship it on Wednesday.');
  await userEvent.keyboard('{Enter}');
  expect((await screen.findByRole('alert')).textContent).toBe(EARLIER_EDIT_SENDING);

  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull());
  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Edit message' }));

  const wait = await screen.findByText(EARLIER_EDIT_SENDING);
  expect(wait).toHaveAttribute('role', 'status');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Edit message' }).textContent).toBe(
    'Ship it on Wednesday.',
  );
  expect(await liveEditsOfRoot()).toEqual(['Ship it on Thursday.']);
});

test('Save that finds the earlier edit just taken for sending says that edit is still saving, not that the message changed', async () => {
  const first = await queue(edit('Ship it on Thursday.'), 'edit');
  renderThread({ coordinator: false });
  await waitFor(() => expect(timesDrawn('Ship it on Thursday.', lastMessage())).toBe(1));
  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Ship it on Thursday.'));
  await userEvent.fill(field, 'Ship it on Wednesday.');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save.getAttribute('aria-disabled')).toBeNull();

  const conflictShown = watchCount(() =>
    timesDrawn('Check the latest message before saving your changes again.'),
  );
  const reads = holdOutboxReads();
  await settleAs(first, { status: 'attempting', attempts: 1 });
  await userEvent.click(save);
  expect(save.getAttribute('aria-disabled')).toBeNull();
  reads.release();

  expect((await screen.findByRole('alert')).textContent).toBe(EARLIER_EDIT_SENDING);
  expect(save).toHaveAccessibleDescription(EARLIER_EDIT_SENDING);
  expect(screen.getByRole('textbox', { name: 'Edit message' }).textContent).toBe(
    'Ship it on Wednesday.',
  );
  expect(await liveEditsOfRoot()).toEqual(['Ship it on Thursday.']);
  expect(new Set(conflictShown())).toEqual(new Set([0]));
});

test('removing the newer of two edits of a message that an earlier version queued offers an undo that brings it back', async () => {
  const older = await queue(edit('Ship it on Thursday.', 'message-root', 1_000), 'edit');
  await settleAs(older, { status: 'failed', attempts: 1 });
  const newer = edit('Ship it on Wednesday.', 'message-root', 2_000);
  await storeWithoutReplacing(older, newer);
  renderThread({ coordinator: false });
  await waitFor(() => expect(timesDrawn('Ship it on Wednesday.', lastMessage())).toBe(1));

  const newerStatus = screen.getByTestId(`comment-outbox-${newer.operationId}`);
  await userEvent.click(within(newerStatus).getByRole('button', { name: 'Remove' }));
  const removed = await screen.findByTestId(`comment-outbox-removed-${newer.operationId}`);
  await waitFor(async () => expect(await liveEditsOfRoot()).toEqual(['Ship it on Thursday.']));
  await userEvent.click(within(removed).getByRole('button', { name: 'Undo' }));

  await waitFor(async () =>
    expect((await liveEditsOfRoot()).sort()).toEqual(
      ['Ship it on Thursday.', 'Ship it on Wednesday.'].sort(),
    ),
  );
  await waitFor(() => expect(timesDrawn('Ship it on Wednesday.', lastMessage())).toBe(1));
  expect(screen.queryByTestId(`comment-outbox-removed-${newer.operationId}`)).toBeNull();
});

test('Undo of a removed edit goes away once a newer edit of the message is saved, so it cannot bring back a second edit', async () => {
  const first = await queue(edit('Ship it on Thursday.'), 'edit');
  await settleAs(first, { status: 'failed', attempts: 1 });
  renderThread({ coordinator: false });
  await waitFor(() => expect(timesDrawn('Ship it on Thursday.', lastMessage())).toBe(1));

  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Remove' }));
  await screen.findByTestId(`comment-outbox-removed-${first}`);
  await waitFor(async () => expect(await liveEditsOfRoot()).toEqual([]));

  await userEvent.click(within(lastMessage()).getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Ship it on Friday.'));
  await userEvent.fill(field, 'Ship it on Wednesday.');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(async () => expect(await liveEditsOfRoot()).toEqual(['Ship it on Wednesday.']));
  await waitFor(() => expect(screen.queryByTestId(`comment-outbox-removed-${first}`)).toBeNull());
  expect(within(lastMessage()).queryByRole('button', { name: 'Undo' })).toBeNull();
  expect(await liveEditsOfRoot()).toEqual(['Ship it on Wednesday.']);
});
