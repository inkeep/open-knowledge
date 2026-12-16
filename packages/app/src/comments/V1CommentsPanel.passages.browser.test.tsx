import type { CommentThread, CommentThreadPassage } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  snapshot: null as unknown as CommentsSnapshot,
  refresh: vi.fn(),
  read: vi.fn(),
}));

vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => null,
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: fixture.refresh,
  useCommentThreads: () => fixture.snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));
vi.mock('./v1-client', () => ({
  createCommentThread: vi.fn(),
  deleteCommentThread: vi.fn(),
  updateCommentThread: vi.fn(),
  deleteCommentMessage: vi.fn(),
  editCommentMessage: vi.fn(),
  readCommentThread: fixture.read,
  replyToCommentThread: vi.fn(),
}));
vi.mock('./thread-bus', () => ({
  emitOpenThread: () => {},
  toggleThread: () => {},
  forgetThread: () => {},
  getThreadCardFocusRequest: () => null,
  pointAtThread: () => {},
  releaseThread: () => {},
  subscribeOpenThread: () => () => {},
  takeThreadCardFocusRequest: () => false,
  useOpenThread: () => null,
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { emitDocPersisted, emitDocumentsChanged } from '@/lib/documents-events';
import { V1CommentsPanel } from './V1CommentsPanel';

function thread(
  threadId: string,
  createdAt: number,
  passage?: CommentThreadPassage,
  place: { documentId: string; path: string } = { documentId: 'doc-1', path: 'notes.md' },
): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    ...place,
    target: { kind: 'text', quote: `${threadId} quote`, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: place.documentId,
        id: `message-${threadId}`,
        threadId,
        createdBy: { userId: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: new Date(createdAt).toISOString(),
        updatedAt: null,
      },
    ],
    passage: passage ?? null,
  };
}

const current = (text: string): CommentThreadPassage => ({ kind: 'current', text });

function answer(threadId: string, passage?: CommentThreadPassage): CommentsResult<CommentThread> {
  return { ok: true, value: thread(threadId, 0, passage) };
}

const unavailable = {
  ok: false,
  reason: 'unavailable',
  status: null,
  source: 'client',
} as const;

function setThreads(threads: readonly CommentThread[]) {
  fixture.snapshot = { status: 'ready', threads, refreshing: false, failure: null };
}

function panel(overrides: Partial<Parameters<typeof V1CommentsPanel>[0]> = {}) {
  return (
    <TooltipProvider>
      <V1CommentsPanel
        docId="doc-1"
        docName="notes.md"
        editor={null}
        principalId="principal-me"
        {...overrides}
      />
    </TooltipProvider>
  );
}

function card(threadId: string): HTMLElement {
  return screen.getByTestId(`comment-thread-${threadId}`);
}

async function findInCard(threadId: string, text: string): Promise<void> {
  await waitFor(() => expect(within(card(threadId)).getByText(text)).toBeTruthy());
}

function cardOrder(): string[] {
  return [...document.querySelectorAll('[data-comment-thread-card]')].map(
    (element) => element.getAttribute('data-testid') ?? '',
  );
}

function deferredReads() {
  const pending = new Map<string, (result: CommentsResult<CommentThread>) => void>();
  fixture.read.mockImplementation(
    (threadId: string) =>
      new Promise((resolve) => {
        pending.set(threadId, resolve);
      }),
  );
  return pending;
}

function settleRead(
  pending: ReturnType<typeof deferredReads>,
  threadId: string,
  result: CommentsResult<CommentThread>,
): void {
  const resolve = pending.get(threadId);
  if (resolve === undefined) throw new Error(`no passage read is in flight for ${threadId}`);
  pending.delete(threadId);
  resolve(result);
}

beforeEach(() => {
  fixture.refresh.mockImplementation(async () => fixture.snapshot);
  fixture.read
    .mockReset()
    .mockImplementation(async (threadId: string) =>
      answer(threadId, current(`${threadId} read passage`)),
    );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('a passage the thread list returned shows at once without a passage read', async () => {
  setThreads([
    thread('kept', 2000, { kind: 'current', text: 'kept listed passage' }),
    thread('gone', 1000, { kind: 'lost', reason: null }),
  ]);
  renderWithI18n(panel());

  expect(within(card('kept')).getByText('“kept listed passage”')).toBeTruthy();
  expect(within(card('gone')).getByText('This text is no longer in the page.')).toBeTruthy();
  expect(within(card('kept')).queryByText('Loading')).toBeNull();
  await act(async () => {});
  expect(fixture.read).not.toHaveBeenCalled();
});

test('only a thread the list answer did not cover is read', async () => {
  setThreads([
    thread('listed', 2000, { kind: 'current', text: 'listed passage' }),
    thread('uncovered', 1000),
  ]);
  renderWithI18n(panel());

  await findInCard('uncovered', '“uncovered read passage”');
  expect(fixture.read.mock.calls).toEqual([['uncovered']]);
});

test('one slow passage read does not hold the other cards on loading', async () => {
  const pending = deferredReads();
  setThreads([thread('slow', 2000), thread('fast', 1000)]);
  renderWithI18n(panel());
  await waitFor(() => expect(pending.size).toBe(2));

  act(() => settleRead(pending, 'fast', answer('fast', current('fast text'))));

  await findInCard('fast', '“fast text”');
  expect(within(card('fast')).queryByText('Loading')).toBeNull();
  expect(within(card('slow')).getByText('Loading')).toBeTruthy();
});

test('a reply neither reloads the passage nor moves the card between sections', async () => {
  setThreads([
    thread('replied', 3000),
    thread('listed', 2000, { kind: 'current', text: 'listed passage' }),
    thread('gone', 1000, { kind: 'lost', reason: null }),
  ]);
  const view = renderWithI18n(panel());
  await findInCard('replied', '“replied read passage”');
  const before = cardOrder();
  const readsBefore = fixture.read.mock.calls.length;
  deferredReads();

  setThreads(
    fixture.snapshot.threads.map((item) =>
      item.id === 'gone' ? item : { ...item, updatedAt: 9000 },
    ),
  );
  view.rerender(panel());
  await act(async () => {});

  expect(within(card('replied')).queryByText('Loading')).toBeNull();
  expect(within(card('replied')).getByText('“replied read passage”')).toBeTruthy();
  expect(cardOrder()).toEqual(before);
  expect(fixture.read).toHaveBeenCalledTimes(readsBefore);
});

test('saving the page refreshes the list for its listed passages instead of reading each one', async () => {
  setThreads([
    thread('first', 2000, { kind: 'current', text: 'first passage' }),
    thread('second', 1000, { kind: 'current', text: 'second passage' }),
  ]);
  renderWithI18n(panel());
  await act(async () => {});

  act(() => emitDocPersisted('notes.md'));

  await waitFor(() =>
    expect(fixture.refresh).toHaveBeenCalledWith({ workspaceId: 'workspace-1', docId: 'doc-1' }),
  );
  expect(fixture.refresh).toHaveBeenCalledTimes(1);
  expect(fixture.read).not.toHaveBeenCalled();
});

test('a thread the list left without a passage shows the passage its thread get returns, current or lost', async () => {
  fixture.read.mockImplementation(async (threadId: string) =>
    answer(
      threadId,
      threadId === 'gone' ? { kind: 'lost', reason: null } : current(`${threadId} read passage`),
    ),
  );
  setThreads([thread('kept', 2000), thread('gone', 1000)]);
  renderWithI18n(panel());

  await findInCard('kept', '“kept read passage”');
  await findInCard('gone', 'This text is no longer in the page.');
});

test('a just-posted thread that joins the list without a passage shows the passage its thread get returns', async () => {
  setThreads([thread('listed', 1000, current('listed passage'))]);
  const view = renderWithI18n(panel());
  await act(async () => {});
  expect(fixture.read).not.toHaveBeenCalled();

  setThreads([...fixture.snapshot.threads, thread('posted', 2000)]);
  view.rerender(panel());

  await findInCard('posted', '“posted read passage”');
  expect(fixture.read.mock.calls).toEqual([['posted']]);
});

test('a thread whose thread get answer has no passage shows it could not be loaded until a retry gets the passage', async () => {
  fixture.read
    .mockResolvedValueOnce(answer('unreadable'))
    .mockResolvedValueOnce(answer('unreadable', current('readable again')));
  setThreads([thread('unreadable', 1000)]);
  renderWithI18n(panel());

  await findInCard('unreadable', "The commented text couldn't be loaded.");
  fireEvent.click(within(card('unreadable')).getByRole('button', { name: 'Try again' }));

  await findInCard('unreadable', '“readable again”');
  expect(
    within(card('unreadable')).queryByText("The commented text couldn't be loaded."),
  ).toBeNull();
});

test('a passage read shows loading, then a retryable failure, never the saved quote', async () => {
  const pending = deferredReads();
  setThreads([thread('attached', 1000)]);
  renderWithI18n(panel());

  await findInCard('attached', 'Loading');
  expect(within(card('attached')).queryByText('“attached quote”')).toBeNull();

  act(() => settleRead(pending, 'attached', unavailable));
  await findInCard('attached', "The commented text couldn't be loaded.");
  expect(within(card('attached')).queryByText('“attached quote”')).toBeNull();

  fixture.read.mockResolvedValueOnce(answer('attached', current('recovered passage')));
  fireEvent.click(within(card('attached')).getByRole('button', { name: 'Try again' }));
  await findInCard('attached', '“recovered passage”');
  expect(within(card('attached')).queryByText("The commented text couldn't be loaded.")).toBeNull();
});

test('two passages failing together make one announcement and no per-card alert', async () => {
  const pending = deferredReads();
  setThreads([thread('first', 2000), thread('second', 1000)]);
  renderWithI18n(panel());
  const region = document.querySelector('[data-slot="comments-announcement"]');
  if (region === null) throw new Error('The comments panel mounted no live region');
  expect(region.getAttribute('role')).toBe('status');
  expect(region.textContent).toBe('');
  const announced: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes) announced.push(node.textContent ?? '');
  });
  observer.observe(region, { childList: true, subtree: true });
  await waitFor(() => expect(pending.size).toBe(2));

  act(() => {
    settleRead(pending, 'first', unavailable);
    settleRead(pending, 'second', answer('second'));
  });

  for (const threadId of ['first', 'second'])
    await findInCard(threadId, "The commented text couldn't be loaded.");
  await waitFor(() => expect(announced).toEqual(["Some commented text couldn't be loaded."]));
  observer.disconnect();
  expect(region.textContent).toBe("Some commented text couldn't be loaded.");
  expect(screen.queryAllByRole('alert')).toEqual([]);
});

test('a passage whose reread fails after its page is saved stays shown as stale', async () => {
  setThreads([thread('attached', 1000)]);
  renderWithI18n(panel());
  await findInCard('attached', '“attached read passage”');
  fixture.read.mockResolvedValue(unavailable);

  act(() => emitDocPersisted('notes.md'));

  await findInCard('attached', "The commented text couldn't be loaded.");
  expect(within(card('attached')).getByText('“attached read passage”')).toBeTruthy();
  expect(
    within(card('attached'))
      .getByRole('button', { name: '“attached read passage”' })
      .hasAttribute('disabled'),
  ).toBe(true);
});

test('saving the page rereads a passage the list did not cover and shows the new text', async () => {
  setThreads([thread('attached', 1000)]);
  renderWithI18n(panel());
  await findInCard('attached', '“attached read passage”');
  fixture.read.mockResolvedValue(answer('attached', current('updated source passage')));

  act(() => emitDocPersisted('notes.md'));

  await findInCard('attached', '“updated source passage”');
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

test('a project save rereads only the passages on the saved page', async () => {
  setThreads([
    thread('attached', 1000),
    thread('other', 2000, undefined, { documentId: 'doc-2', path: 'other.md' }),
  ]);
  renderWithI18n(panel({ view: 'project' }));
  await findInCard('attached', '“attached read passage”');
  await findInCard('other', '“other read passage”');
  fixture.read.mockImplementation(async (threadId: string) =>
    answer(threadId, current(`updated ${threadId} passage`)),
  );

  act(() => emitDocPersisted('notes.md'));

  await findInCard('attached', '“updated attached passage”');
  expect(within(card('other')).getByText('“other read passage”')).toBeTruthy();
  expect(fixture.read.mock.calls.map(([threadId]) => threadId).sort()).toEqual([
    'attached',
    'attached',
    'other',
  ]);
});

test('a project view with a page open in the editor reads and rereads passages on another page', async () => {
  setThreads([thread('other', 1000, undefined, { documentId: 'doc-2', path: 'other.md' })]);
  const editor = {
    on: () => {},
    off: () => {},
    isEditable: true,
    isDestroyed: true,
  } as unknown as Editor;
  renderWithI18n(panel({ editor, view: 'project' }));
  await findInCard('other', '“other read passage”');
  fixture.read.mockResolvedValue(answer('other', current('updated other passage')));

  act(() => emitDocPersisted('other.md'));

  await findInCard('other', '“updated other passage”');
});

test('a reconnect rereads a passage the list did not cover', async () => {
  setThreads([thread('attached', 1000)]);
  renderWithI18n(panel());
  await findInCard('attached', '“attached read passage”');
  fixture.read.mockResolvedValue(answer('attached', current('replayed acknowledgement passage')));

  act(() => emitDocumentsChanged(['comments'], { reconnect: true }));

  await findInCard('attached', '“replayed acknowledgement passage”');
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

test('a failed passage read is tried again when the thread list refreshes', async () => {
  fixture.read
    .mockResolvedValueOnce(unavailable)
    .mockResolvedValueOnce(answer('attached', current('recovered passage')));
  setThreads([thread('attached', 1000)]);
  const view = renderWithI18n(panel());
  await findInCard('attached', "The commented text couldn't be loaded.");

  setThreads(fixture.snapshot.threads.map((item) => ({ ...item })));
  view.rerender(panel());

  await findInCard('attached', '“recovered passage”');
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

test('an unfamiliar target keeps the discussion readable without offering passage actions', async () => {
  setThreads([
    { ...thread('future', 1), target: { kind: 'unknown', raw: { kind: 'image' } } },
    thread('current', 2, current('listed passage')),
  ]);
  renderWithI18n(panel());
  await findInCard('future', "This version of OpenKnowledge can't locate this comment.");
  await findInCard('future', 'future body');
  await findInCard('current', '“listed passage”');
  expect(fixture.read).not.toHaveBeenCalled();
  expect(within(card('future')).queryByRole('button', { name: 'Try again' })).toBeNull();
});
