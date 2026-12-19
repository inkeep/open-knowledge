import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type CommentThread,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { directBrainMembers } from '@/lib/data/brain-member-page.test-helper';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from '@/lib/data/clients/cloud-answers.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { pageBrainKey } from '@/lib/storage-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentDraftScope } from './comment-draft-repository';
import type { CommentsResult } from './v1-client';

const fixture = vi.hoisted(() => ({
  listThreads:
    vi.fn<
      (
        request: { docId?: string },
        options?: {
          readonly signal?: AbortSignal;
          readonly onPage?: (threads: readonly CommentThread[]) => void;
        },
      ) => Promise<CommentsResult<readonly CommentThread[]>>
    >(),
  draftScope: null as CommentDraftScope | null,
}));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads: fixture.listThreads,
}));
vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => fixture.draftScope,
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import {
  type CloudPlace,
  documentThread,
  leaveCloudPlaces,
  newCloudPlace,
  openCloudPlace,
  openPlaceCacheScope,
  pageCloudServer,
} from './cached-comments.test-helper';
import { claimCommentAgentLaunch, recordCommentAgentChat } from './comment-agent-launches';
import {
  enqueueCommentOperation,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';
import { readCachedCommentThreadList } from './comment-thread-list-cache';
import { emitOpenThread, requestThreadCardFocus } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

const QUEUED_REPLY = 'Queued while the list was still loading.';
const NO_COMMENTS = 'No comments yet. Select text in the document to add one.';

function renderPanel(place: CloudPlace) {
  return renderWithI18n(
    <TooltipProvider>
      <V1CommentsPanel
        docId={place.docId}
        documentPath="notes.md"
        editor={null}
        principalId={place.accountId}
      />
    </TooltipProvider>,
  );
}

function installCommentDirectory(place: CloudPlace) {
  const members = directBrainMembers('editor', [
    {
      userId: place.accountId,
      name: place.accountId,
      email: 'surveyor@example.com',
      role: 'editor',
    },
  ]);
  const brain = `/v1/brains/${place.brainId}`;
  const fetch = globalThis.fetch;
  const directory = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      request.method === 'GET' &&
      url.origin === location.origin &&
      request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId) === place.accountId
    ) {
      if (
        url.pathname === `/brains/${place.brainId}${brain}/comments/mention-candidates` &&
        !url.search
      )
        return Promise.resolve(
          Response.json({ candidates: [], people: [], peopleComplete: false }),
        );
      if (url.pathname === brain)
        return Promise.resolve(
          Response.json(
            cloudBrainAnswer({ brainId: place.brainId, workspaceId: 'wsp_cached', alias: 'docs' }),
          ),
        );
      if (url.pathname === '/v1/workspaces')
        return Promise.resolve(
          Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'wsp_cached', alias: 'acme' }])),
        );
      const accessFrom = url.searchParams.get('accessFrom');
      if (
        url.pathname === `${brain}/members` &&
        (accessFrom === null || accessFrom === 'workspace')
      )
        return Promise.resolve(
          Response.json({
            items: accessFrom === 'workspace' ? [] : members,
            nextCursor: null,
          } satisfies PublicApiOutputs['brains']['members']['list']),
        );
    }
    return fetch(request);
  });
  onTestFinished(() => directory.mockRestore());
}

function panelState(): string | null {
  return (
    document.querySelector('[data-comments-state]')?.getAttribute('data-comments-state') ?? null
  );
}

async function queueReply(scope: CommentDraftScope, place: CloudPlace, threadId: string) {
  const session = await openCommentDraftSession(scope);
  const draft = await saveCommentDraft(
    session,
    {
      id: `reply-${threadId}`,
      kind: 'reply',
      docId: place.docId,
      threadId,
      value: { body: QUEUED_REPLY, mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, `reply-${threadId}`, draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId,
    payload: { body: QUEUED_REPLY },
  });
}

function draftScopeOf(place: CloudPlace): CommentDraftScope {
  const brainKey = pageBrainKey();
  if (brainKey === null) throw new Error('the fixture brain has no key');
  return {
    backendId: pageCloudServer(),
    brainKey,
    principalId: place.accountId,
    branch: 'main',
  };
}

async function cacheFromEarlierVisit(place: CloudPlace, thread: CommentThread) {
  fixture.listThreads.mockResolvedValue({ ok: true, value: [thread] });
  renderPanel(place);
  await waitFor(() => expect(panelState()).toBe('ready'));
  const scope = openPlaceCacheScope();
  await vi.waitFor(async () =>
    expect(await readCachedCommentThreadList(scope, place.docId)).toEqual([thread]),
  );
  cleanup();
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
      holdsAccountSettings: () => false,
    }),
  );
});

afterEach(() => {
  cleanup();
  fixture.listThreads.mockReset();
  fixture.draftScope = null;
  leaveCloudPlaces();
  localStorage.clear();
});

test('after a reload the panel shows the cached threads and a queued reply at once, and the first read replaces the threads', async () => {
  const place = newCloudPlace();
  const cachedThread = documentThread(place.docId, 'thread-deleted-elsewhere', 'Cached comment');
  openCloudPlace(place);
  fixture.draftScope = draftScopeOf(place);
  await cacheFromEarlierVisit(place, cachedThread);
  await queueReply(fixture.draftScope, place, cachedThread.id);

  openCloudPlace(place);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  fixture.listThreads.mockReturnValue(read.promise);
  renderPanel(place);

  const card = await screen.findByTestId(`comment-thread-${cachedThread.id}`);
  expect(panelState()).toBe('cached:threads');
  expect(document.querySelector('[data-comments-state]')?.getAttribute('aria-busy')).toBe('true');
  expect(within(card).getByText('Cached comment')).toBeTruthy();
  expect(screen.queryByRole('status', { name: 'Comments' })).toBeNull();
  expect(await within(card).findByText(QUEUED_REPLY)).toBeTruthy();

  await act(async () => read.resolve({ ok: true, value: [] }));

  await waitFor(() => expect(panelState()).toBe('ready'));
  expect(screen.queryByText('Cached comment')).toBeNull();
  expect(await screen.findByText(QUEUED_REPLY)).toBeTruthy();
});

test.each([
  { read: 'names the linked reply', listsReply: true },
  { read: 'no longer names the linked reply', listsReply: false },
])(
  'a reply link opened on cached threads lands where the first read $read',
  async ({ listsReply }) => {
    const place = newCloudPlace();
    const cachedThread = documentThread(place.docId, 'thread-cached', 'Cached comment');
    const replied: CommentThread = {
      ...cachedThread,
      messages: [
        ...cachedThread.messages,
        { ...cachedThread.messages[0], id: 'reply-new', body: 'Posted since the last visit' },
      ],
    };
    openCloudPlace(place);
    installCommentDirectory(place);
    onTestFinished(() => emitOpenThread(null));
    await cacheFromEarlierVisit(place, cachedThread);

    openCloudPlace(place);
    const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
    fixture.listThreads.mockReturnValue(read.promise);
    renderPanel(place);
    const card = await screen.findByTestId('comment-thread-thread-cached');
    expect(panelState()).toBe('cached:threads');
    act(() => {
      requestThreadCardFocus('thread-cached', 'reply-new');
      emitOpenThread('thread-cached');
    });

    await act(async () => read.resolve({ ok: true, value: [listsReply ? replied : cachedThread] }));

    await waitFor(() => expect(panelState()).toBe('ready'));
    const landed = listsReply
      ? (await screen.findByText('Posted since the last visit')).closest('li')
      : card;
    await waitFor(() => expect(document.activeElement).toBe(landed));
  },
);

test('a link to a reply that is open for editing focuses that reply under its own name', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  installCommentDirectory(place);
  onTestFinished(() => emitOpenThread(null));
  fixture.draftScope = draftScopeOf(place);
  const listed = documentThread(place.docId, 'thread-edited', 'Which day?');
  const reply = {
    ...listed.messages[0],
    id: 'reply-edited',
    createdBy: { id: place.accountId, name: '', image: null, email: '' },
    body: 'Ship it on Monday',
  };
  fixture.listThreads.mockResolvedValue({
    ok: true,
    value: [{ ...listed, messages: [...listed.messages, reply] }],
  });
  renderPanel(place);
  await screen.findByText(reply.body);
  act(() => emitOpenThread('thread-edited'));
  await page
    .getByRole('listitem')
    .filter({ hasText: reply.body })
    .getByRole('button', { name: 'Edit message' })
    .click();
  const editor = page.getByRole('textbox', { name: 'Edit message' });
  await expect.element(editor).toHaveFocus();

  act(() => {
    requestThreadCardFocus('thread-edited', reply.id);
    emitOpenThread('thread-edited');
  });

  const edited = page.getByRole('listitem', { name: new RegExp(reply.body) });
  await expect.element(edited).toHaveFocus();
  await expect.element(edited.getByRole('textbox', { name: 'Edit message' })).toBeVisible();
});

test('a first load read over several pages shows the first page at once and the rest when the read answers', async () => {
  const place = newCloudPlace();
  const newest = documentThread(place.docId, 'thread-newest', 'Newest comment');
  const oldest = documentThread(place.docId, 'thread-oldest', 'Oldest comment');
  openCloudPlace(place);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  fixture.listThreads.mockImplementation(async (_request, options) => {
    await Promise.resolve();
    options?.onPage?.([newest]);
    return read.promise;
  });
  renderPanel(place);

  expect(await screen.findByText('Newest comment')).toBeTruthy();
  expect(panelState()).toBe('cached:threads');
  expect(document.querySelector('[data-comments-state]')?.getAttribute('aria-busy')).toBe('true');
  expect(screen.queryByText('Oldest comment')).toBeNull();
  expect(screen.queryByRole('status', { name: 'Comments' })).toBeNull();

  await act(async () => read.resolve({ ok: true, value: [newest, oldest] }));

  await waitFor(() => expect(panelState()).toBe('ready'));
  expect(screen.getByText('Newest comment')).toBeTruthy();
  expect(screen.getByText('Oldest comment')).toBeTruthy();
});

test('after a reload, cached threads that are all resolved keep the loading cards until the first read', async () => {
  const place = newCloudPlace();
  const resolvedThread = {
    ...documentThread(place.docId, 'thread-resolved', 'Resolved comment'),
    status: 'resolved' as const,
  };
  openCloudPlace(place);
  await cacheFromEarlierVisit(place, resolvedThread);

  openCloudPlace(place);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  fixture.listThreads.mockReturnValue(read.promise);
  renderPanel(place);

  await waitFor(() => expect(panelState()).toBe('cached:threads'));
  expect(screen.getByRole('status', { name: 'Comments' })).toBeTruthy();
  expect(screen.queryByText(NO_COMMENTS)).toBeNull();

  await act(async () => read.resolve({ ok: true, value: [resolvedThread] }));

  await waitFor(() => expect(panelState()).toBe('ready'));
  expect(screen.queryByRole('status', { name: 'Comments' })).toBeNull();
  expect(screen.getByText(NO_COMMENTS)).toBeTruthy();
});

test('when the first read fails while focus is in a cached card, focus moves to Try again', async () => {
  const place = newCloudPlace();
  const cachedThread = documentThread(place.docId, 'thread-cached', 'Cached comment');
  openCloudPlace(place);
  await cacheFromEarlierVisit(place, cachedThread);

  openCloudPlace(place);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  fixture.listThreads.mockReturnValue(read.promise);
  renderPanel(place);
  const card = await screen.findByTestId(`comment-thread-${cachedThread.id}`);
  card.focus();
  expect(document.activeElement).toBe(card);

  await act(async () =>
    read.resolve({ ok: false, reason: 'unreachable', status: null, source: 'network' }),
  );

  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(card.isConnected).toBe(false);
  expect(document.activeElement).toBe(retry);
});

test('revealing another comment keeps the panel header reachable while your desktop agent is working', async ({
  signal,
}) => {
  const place = newCloudPlace();
  installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      agents: {
        endpoint: async () => ({ brainId: place.brainId, endpoint: null }),
        catalog: async () => null,
      },
    },
  });
  openCloudPlace(place);
  installCommentDirectory(place);
  onTestFinished(() => emitOpenThread(null));
  const threads = Array.from({ length: 12 }, (_, i) => ({
    ...documentThread(
      place.docId,
      `survey-${i}`,
      'Check the sample reading for this station. '.repeat(18),
    ),
    createdAt: new Date(i + 1).toISOString(),
  }));
  const oldest = threads[0];
  const newest = threads[threads.length - 1];
  const agent = { source: 'registry', id: 'survey-sample', name: 'Survey Sample' } as const;
  const message = {
    ...oldest.messages[0],
    id: 'request',
    createdBy: { id: place.accountId, name: '', image: null, email: '' },
    body: `${commentAgentMentionToken(agent.id)} Verify the sample.`,
  };
  oldest.messages.push(message);
  const chat = {
    agent,
    threadId: crypto.randomUUID(),
    commentThreadId: oldest.id,
    title: 'Verify the sample',
    status: 'running',
    lastSeq: 0,
    createdAt: 1,
    lastActivityAt: 1,
  } satisfies ThreadInfo;
  const launch = { threadId: oldest.id, requestMessageId: message.id, agentId: agent.id };
  fixture.listThreads.mockResolvedValue({ ok: true, value: threads });
  const { container } = renderPanel(place);
  Object.assign(container.style, {
    position: 'relative',
    overflow: 'hidden',
    height: '50vh',
    width: '24rem',
  });
  const ownerCard = await screen.findByTestId(`comment-thread-${oldest.id}`);
  act(() => emitOpenThread(oldest.id));
  await within(ownerCard).findByRole('textbox', { name: 'Reply' });
  expect(container.scrollHeight, 'ordinary comments scroll inside the list').toBe(
    container.clientHeight,
  );
  await claimCommentAgentLaunch(launch);
  await recordCommentAgentChat(launch, { chatId: chat.threadId, sinceSeq: -1 });
  getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'threads', threads: [chat] }));
  const badge = page.elementLocator(ownerCard).getByText(/ · Working$/);
  await expect.element(badge).toBeInTheDocument();
  const working = badge.element();
  const target = screen.getByTestId(`comment-thread-${newest.id}`);
  const list = target.closest<HTMLElement>('[data-slot="panel-body"]');
  if (!list) throw new Error('Expected the comment in the scrolling list');
  list.scrollTop = list.scrollHeight;
  expect(target.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    list.getBoundingClientRect().top,
  );
  const header = screen.getByRole('heading', { name: 'Comments' });
  const headerTop = header.getBoundingClientRect().top;
  const revealed = new Promise<void>((resolve) => {
    const onScrollEnd = () => {
      if (target.getBoundingClientRect().bottom <= list.getBoundingClientRect().top) return;
      list.removeEventListener('scrollend', onScrollEnd);
      resolve();
    };
    list.addEventListener('scrollend', onScrollEnd, { signal });
  });
  act(() => emitOpenThread(newest.id));
  await revealed;
  expect(target.getBoundingClientRect().bottom).toBeGreaterThan(list.getBoundingClientRect().top);
  expect(working.isConnected).toBe(true);
  expect.soft(header.getBoundingClientRect().top).toBe(headerTop);
  expect(container.scrollHeight).toBe(container.clientHeight);
});
