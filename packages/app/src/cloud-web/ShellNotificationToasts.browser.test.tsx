import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { expectToastExpiresIn, shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { brainScopeFromPath, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { reportBrainAccountChanged } from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import { resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { notification, threadIdFor } from '@/notifications/notifications-api.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import {
  ACME,
  closeShell,
  DOCS,
  LAUNCH,
  mention,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';

beforeEach(() => {
  serveLocalBrainBootstrap();
});

afterEach(resetLeaveRequestsForTests);

afterEach(async () => {
  try {
    await closeShell();
  } finally {
    act(() => switchBrainScope(getBrainScope()));
  }
});

function onlyToast(): HTMLElement {
  const toasts = shownNoticeCards();
  expect(toasts).toHaveLength(1);
  const [shown] = toasts;
  if (shown === undefined) throw new Error('no toast');
  return shown;
}

function toastTitle(shown: HTMLElement): string {
  return shown.querySelector('[data-slot="notice-title"]')?.textContent ?? '';
}

test("a mention in the open workspace shows one toast in the bell's words, with the brain and Open", async () => {
  const shell = await openShellAt('/acme');

  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await shell.poll(mention('kim'));
  await act(() => vi.advanceTimersByTimeAsync(0));

  const card = page.getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' });
  expect(card.element()).toBeVisible();
  expect(shownNoticeCards()).toHaveLength(1);
  const [shown] = shownNoticeCards();
  if (shown === undefined) throw new Error('no toast');
  expect(toastTitle(shown)).toBe('Alex mentioned you in Q3 plan');
  expect(
    shown
      .querySelector('[data-slot="notice-icon"] [data-testid="inbox-row-kind"]')
      ?.getAttribute('data-kind'),
  ).toBe('mention');
  expect(within(shown).getByText('Roadmap')).toBeTruthy();
  expect(within(shown).getByRole('button', { name: 'Open' })).toBeTruthy();
  expect(shown.textContent).not.toContain('Acme');
  await expectToastExpiresIn(card, 10_000);
});

test('several new notifications fold into one summary toast that keeps counting', async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(mention('kim'), mention('lee', { brainId: LAUNCH.brainId }));
  await waitFor(() => expect(screen.getByText('2 new notifications')).toBeTruthy());
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();

  await shell.poll(mention('sam'));
  await waitFor(() => expect(screen.getByText('3 new notifications')).toBeTruthy());
  onlyToast();
});

test('a summary counts each new notification, including another one on a subject it already shows', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'), mention('lee', { brainId: LAUNCH.brainId }));
  await waitFor(() => expect(screen.getByText('2 new notifications')).toBeTruthy());

  await shell.poll(
    mention('kim-reply', {
      eventName: 'comment_reply',
      subject: { kind: 'comment_thread', id: threadIdFor('thread-kim') },
    }),
  );

  await waitFor(() => expect(screen.getByText('3 new notifications')).toBeTruthy());
  onlyToast();
});

test('more than a page of new notifications at once shows one summary counting every one collected', async () => {
  const shell = await openShellAt('/acme');
  const thread = (id: string) => ({ kind: 'comment_thread', id }) as const;
  const replies = Array.from({ length: 120 }, (_, index) =>
    mention(`burst-${index}`, {
      eventName: 'comment_reply',
      subject: thread(index % 2 === 0 ? threadIdFor('thread-even') : threadIdFor('thread-odd')),
    }),
  );

  await shell.poll(...replies);

  await waitFor(() => expect(screen.getByText('120 new notifications')).toBeTruthy());
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test('a summary for more than a page of replies on one thread stays a summary, counting on, when one more reply to that thread arrives', async () => {
  const shell = await openShellAt('/acme');
  const thread = { kind: 'comment_thread', id: threadIdFor('thread-burst') } as const;
  const replies = Array.from({ length: 120 }, (_, index) =>
    mention(`burst-${index}`, { eventName: 'comment_reply', subject: thread }),
  );
  await shell.poll(...replies);
  await waitFor(() => expect(screen.getByText('120 new notifications')).toBeTruthy());

  await shell.poll(mention('burst-late', { eventName: 'comment_reply', subject: thread }));

  await waitFor(() => expect(screen.getByText('121 new notifications')).toBeTruthy());
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test('the single and summary notifications both use the neutral popover surface', async () => {
  const sample = document.createElement('div');
  sample.style.backgroundColor = 'var(--popover)';
  document.body.append(sample);
  onTestFinished(() => sample.remove());
  const popoverColor = getComputedStyle(sample).backgroundColor;
  expect(popoverColor).not.toBe('rgba(0, 0, 0, 0)');
  const shell = await openShellAt('/acme');

  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());
  expect(getComputedStyle(onlyToast()).backgroundColor).toBe(popoverColor);

  await shell.poll(mention('lee', { brainId: LAUNCH.brainId }));
  await waitFor(() => expect(screen.getByText('2 new notifications')).toBeTruthy());
  await waitFor(() => expect(getComputedStyle(onlyToast()).backgroundColor).toBe(popoverColor));
});

test('a later notification on the same subject replaces its toast instead of stacking', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await shell.poll(
    mention('kim-reply', {
      eventName: 'comment_reply',
      subject: { kind: 'comment_thread', id: threadIdFor('thread-kim') },
    }),
  );

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex replied in Q3 plan'));
});

test('Open routes to another brain without reading the mention before its thread is shown', async () => {
  const navigations = recordDocumentNavigations();
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Open' }));

  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/roadmap/'));
  expect(shell.router.state.location.searchStr).toBe(`?thread=${threadIdFor('thread-kim')}`);
  expect(shell.router.state.location.hash).toBe('');
  expect(navigations.urls()).toEqual([]);
  expect(shell.notifications.markReadBodies).toEqual([]);
});

test('Open returns to the mentioned thread after a switch within its workspace', async () => {
  const shell = await openShellAt('/acme/roadmap/');
  await shell.poll(mention('kim'));
  const open = page
    .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
    .getByRole('button', { name: 'Open' });
  await expect.element(open).toBeVisible();

  await act(() =>
    shell.router.navigate({
      to: '/$workspace/$brain/',
      params: { workspace: 'acme', brain: 'launch' },
    }),
  );
  expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/launch/');
  await open.click();
  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/roadmap/'));
  expect(shell.router.state.location.searchStr).toBe(`?thread=${threadIdFor('thread-kim')}`);
  expect(shell.notifications.markReadBodies).toEqual([]);
});

test('Open routes within the brain without reading the mention before its thread is shown', async () => {
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/acme/roadmap/');
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  const navigations = recordDocumentNavigations();
  act(() => switchBrainScope(brainScopeFromPath('/acme/roadmap/')));
  const shell = await openShellAt('/acme/roadmap/');
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(input instanceof Request ? input.url : String(input), location.href)
      .pathname;
    return pathname.endsWith(`/comments/${threadIdFor('thread-kim')}`)
      ? Promise.resolve(
          Response.json(
            {
              code: 'NOT_FOUND',
              message: 'Comment thread not found',
              data: { resource: 'comment-thread' },
            },
            { status: 404 },
          ),
        )
      : beneath(input, init);
  });
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));
  const before = navigations.all.length;
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());
  const pushed: string[] = [];
  const pushState = history.pushState;
  history.pushState = function (data, unused, url) {
    pushed.push(String(url));
    pushState.call(this, data, unused, url);
  };
  onTestFinished(() => {
    history.pushState = pushState;
  });

  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Open' }));

  await waitFor(() =>
    expect(pushed).toContain(`/acme/roadmap/?thread=${threadIdFor('thread-kim')}`),
  );
  expect(navigations.urls().slice(before)).toEqual([]);
  expect(shell.router.state.location.pathname).toBe('/acme/roadmap/');
  expect(shell.notifications.markReadBodies).toEqual([]);
});

test.each(['Inbox', 'arrival toast'] as const)(
  '%s keeps an upload and an unread mention when opening is cancelled',
  async (surface) => {
    const path = '/acme/launch/';
    const runnerUrl = location.href;
    history.replaceState(history.state, '', path);
    onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
    act(() => switchBrainScope(brainScopeFromPath(path)));
    const shell = await openShellAt(path);
    await waitFor(() => expect(shell.router.state.status).toBe('idle'));

    const kim = mention('kim');
    const response = Promise.withResolvers<Response>();
    let uploadRequested = false;
    const queue = createCloudUploadQueue({
      client: testUploadClient(() => {
        uploadRequested = true;
        return response.promise;
      }),
    });
    __resetCloudUploadQueueForTests(queue);
    const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
      parentDocName: 'notes.md',
    });
    try {
      await waitFor(() => expect(uploadRequested).toBe(true));

      const openUnreadInbox = async () => {
        await page.getByTestId('notification-bell').click();
        const inbox = page.getByTestId('inbox-popover');
        const unread = inbox.getByRole('switch', { name: 'Unread', exact: true });
        await expect.element(unread).toBeVisible();
        if (unread.element().getAttribute('aria-checked') !== 'true') await unread.click();
        return inbox;
      };
      const mentionName = { name: /^Unread: Alex mentioned you in Q3 plan/ };
      if (surface === 'Inbox') {
        shell.notifications.items.push(kim);
        const inbox = await openUnreadInbox();
        await inbox.getByRole('link', mentionName).click();
      } else {
        await shell.poll(kim);
        await page
          .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
          .getByRole('button', { name: 'Open', exact: true })
          .click();
      }

      const prompt = page.getByTestId('sync-status-leave-request');
      await prompt.getByRole('button', { name: 'Keep uploading' }).click();
      await expect.element(prompt).not.toBeInTheDocument();
      expect(shell.router.state.location.pathname).toBe(path);
      expect(hasPendingCloudUploads()).toBe(true);
      expect(shell.notifications.markReadBodies).toEqual([]);
      const inbox = await openUnreadInbox();
      await expect.element(inbox.getByRole('link', mentionName)).toBeVisible();
    } finally {
      upload.cancel();
      response.resolve(new Response(null, { status: 503 }));
      await upload.settled;
      __resetCloudUploadQueueForTests();
    }
  },
);

test("with an upload running, opening a mention asks in the sync dot's popover with focus on Keep uploading, and Switch and stop uploads goes there", async () => {
  const path = '/acme/launch/';
  const runnerUrl = location.href;
  history.replaceState(history.state, '', path);
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath(path)));
  const shell = await openShellAt(path);
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));

  const kim = mention('kim');
  const response = Promise.withResolvers<Response>();
  let uploadRequested = false;
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => {
      uploadRequested = true;
      return response.promise;
    }),
  });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentDocName: 'notes.md',
  });
  try {
    await waitFor(() => expect(uploadRequested).toBe(true));
    await shell.poll(kim);
    await page
      .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
      .getByRole('button', { name: 'Open', exact: true })
      .click();

    const prompt = page.getByTestId('sync-status-leave-request');
    await expect.element(prompt.getByRole('button', { name: 'Keep uploading' })).toHaveFocus();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await prompt.getByRole('button', { name: 'Switch and stop uploads' }).click();

    await expect.element(prompt).not.toBeInTheDocument();
    await waitFor(() => expect(shell.router.state.location.pathname).toBe('/acme/roadmap/'));
    expect(hasPendingCloudUploads()).toBe(false);
  } finally {
    upload.cancel();
    response.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  }
});

const SHARED_DOCUMENT_ID = '00000000-0000-4000-8000-0000000000f1';

const UNLISTED_BRAIN_ID = '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c6f';

function fileShared(brainId: string = LAUNCH.brainId) {
  return notification({
    id: 'shared-launch-plan',
    workspaceId: ACME.workspaceId,
    brainId,
    subject: { kind: 'document', id: SHARED_DOCUMENT_ID },
    title: 'launch-plan',
  });
}

test('a file shared with you as it arrives toasts with no brain and Open goes to the file', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(0));
  await settled();
  const before = sharedFileReads();
  shell.settings.sharedFilePages = [
    [
      {
        id: SHARED_DOCUMENT_ID,
        brainId: LAUNCH.brainId,
        title: 'launch-plan',
        sharedBy: {
          userId: 'user-sharer',
          name: 'Alex',
          image: null,
          email: 'sharer@example.test',
        },
        etag: '"grant_1"',
        sharedAt: '2026-11-03T14:29:52.642Z',
        createdAt: '2026-11-03T14:29:52.642Z',
        workspace: ACME,
        url: 'https://example.com/acme/private-plans/~/launch-plan',
      },
    ],
  ];

  await shell.poll(fileShared());

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(sharedFileReads()).toBe(before + 1);
  const shown = onlyToast();
  expect(shown.querySelector('[data-slot="notice-description"]')).toBeNull();
  await userEvent.click(within(shown).getByRole('button', { name: 'Open' }));

  await waitFor(() =>
    expect({
      pathname: shell.router.state.resolvedLocation?.pathname,
      hash: shell.router.state.resolvedLocation?.hash,
    }).toEqual({ pathname: '/acme/private-plans/~/launch-plan', hash: '' }),
  );
});

test('a file shared with you from a brain you cannot list toasts without re-reading your brains', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const brainReads = () =>
    shell.settings.requests.filter((request) => request.operation === 'brains.list').length;
  const brainReadsBefore = brainReads();

  await shell.poll(fileShared(UNLISTED_BRAIN_ID));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
  expect(brainReads()).toBe(brainReadsBefore);
});

test('a file shared with you still toasts without Open when the shared files cannot be read', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  await waitFor(() =>
    expect(
      shell.settings.requests.some((request) => request.operation === 'me.sharedDocuments.list'),
    ).toBe(true),
  );
  shell.settings.failNext('me.sharedDocuments.list', { status: 403 });

  await shell.poll(fileShared());

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test('being added to a brain toasts and Open switches to it', async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(
    notification({
      id: 'added-roadmap',
      workspaceId: ACME.workspaceId,
      subject: { kind: 'brain', id: ROADMAP.brainId },
      title: 'Roadmap',
    }),
  );

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex added you to Roadmap'));
  const shown = onlyToast();
  expect(shown.querySelector('[data-slot="notice-description"]')).toBeNull();
  await userEvent.click(within(shown).getByRole('button', { name: 'Open' }));

  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/roadmap/'));
});

test("being added to the brain the window shows at a document, Open takes the window to that brain's root", async () => {
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/acme/roadmap/~/notes');
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath('/acme/roadmap/')));
  const shell = await openShellAt('/acme/roadmap/~/notes');
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));
  expect(shell.router.state.matches.map(({ routeId }) => routeId)).toContain(
    '/$workspace/$brain/_editor',
  );

  await shell.poll(
    notification({
      id: 'added-shown-brain',
      workspaceId: ACME.workspaceId,
      subject: { kind: 'brain', id: ROADMAP.brainId },
      title: 'Roadmap',
    }),
  );
  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex added you to Roadmap'));
  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Open' }));

  await waitFor(() => expect(shell.router.state.location.pathname).toBe('/acme/roadmap/'));
});

test('a brain still missing after one more read shows the toast without Open', async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(mention('kim', { brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c69' }));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex mentioned you in Q3 plan'));
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test("a notification for another workspace shows nothing in this one's frame", async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(mention('docs', { workspaceId: DOCS.workspaceId }), mention('kim'));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex mentioned you in Q3 plan'));
});

test('switching to another workspace dismisses the toast', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await act(() => shell.router.navigate({ to: '/$workspace', params: { workspace: DOCS.alias } }));

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
});

test("the page's account changing dismisses the toast", async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  act(() => reportBrainAccountChanged());

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
});

test("closing a toast leaves the bell's list open", async () => {
  const shell = await openShellAt('/acme');
  await userEvent.click(await screen.findByTestId('notification-bell'));
  await screen.findByRole('dialog', { name: 'Inbox for Acme' });
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Close toast' }));

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
  expect(screen.getByRole('dialog', { name: 'Inbox for Acme' })).toBeTruthy();
});

async function settled(): Promise<void> {
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

test('Shared with you rereads when a file shared with you arrives, even from a workspace that is not open', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(0));
  await settled();
  const before = sharedFileReads();
  const launchPlan = {
    id: SHARED_DOCUMENT_ID,
    brainId: LAUNCH.brainId,
    title: 'launch-plan',
    sharedBy: { userId: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
    etag: '"grant_1"',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspace: DOCS,
    url: 'https://example.com/docs/~/launch-plan',
  };
  shell.settings.sharedFilePages = [[launchPlan]];

  await shell.poll(
    notification({
      id: 'shared-in-docs',
      workspaceId: DOCS.workspaceId,
      brainId: LAUNCH.brainId,
      subject: { kind: 'document', id: SHARED_DOCUMENT_ID },
      title: 'launch-plan',
    }),
  );

  await waitFor(() =>
    expect(
      queryClient
        .getQueriesData({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
        .map(([, data]) => data),
    ).toEqual([{ items: [{ ...launchPlan, id: SHARED_DOCUMENT_ID }] }]),
  );
  expect(sharedFileReads()).toBe(before + 1);
  await settled();
  expect(shownNoticeCards()).toHaveLength(0);
});

function retryAtOnce(): void {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 0 } });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
}

function sharedFilesQuery() {
  return queryClient.getQueryCache().findAll({
    predicate: ({ queryKey }) => queryKey.includes('shared-files'),
  })[0];
}

function whenSharedFilesWillRetry(then: () => void): void {
  const stop = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'failed') return;
    if (!event.query.queryKey.includes('shared-files')) return;
    stop();
    then();
  });
  onTestFinished(stop);
}

async function openShellWithSharedFilesRead() {
  const shell = await openShellAt('/acme', [], [[]]);
  await waitFor(() =>
    expect(
      shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list'),
    ).not.toHaveLength(0),
  );
  await settled();
  return shell;
}

test('a share toast still shows when the Shared with you reread it triggers is paused offline', async () => {
  retryAtOnce();
  const shell = await openShellWithSharedFilesRead();
  onTestFinished(() => onlineManager.setOnline(true));
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  onTestFinished(() => connection.mockRestore());
  shell.settings.failNext('me.sharedDocuments.list', { status: 503 });
  whenSharedFilesWillRetry(() => {
    connection.mockReturnValue(false);
    onlineManager.setOnline(false);
  });

  await shell.poll(fileShared());
  await waitFor(() => expect(sharedFilesQuery()?.state.fetchStatus).toBe('paused'));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
});

test('a share toast waits for a Shared with you reread paused while the window is hidden, and opens the file', async () => {
  retryAtOnce();
  const shell = await openShellWithSharedFilesRead();
  shell.settings.sharedFilePages = [
    [
      {
        id: SHARED_DOCUMENT_ID,
        brainId: LAUNCH.brainId,
        title: 'launch-plan',
        sharedBy: {
          userId: 'user-sharer',
          name: 'Alex',
          image: null,
          email: 'sharer@example.test',
        },
        etag: '"grant_1"',
        sharedAt: '2026-11-03T14:29:52.642Z',
        createdAt: '2026-11-03T14:29:52.642Z',
        workspace: ACME,
        url: 'https://example.com/acme/private-plans/~/launch-plan',
      },
    ],
  ];
  onTestFinished(() => focusManager.setFocused(undefined));
  shell.settings.failNext('me.sharedDocuments.list', { status: 503 });
  whenSharedFilesWillRetry(() => focusManager.setFocused(false));

  await shell.poll(fileShared());
  await waitFor(() => expect(sharedFilesQuery()?.state.fetchStatus).toBe('paused'));
  focusManager.setFocused(true);

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(within(onlyToast()).getByRole('button', { name: 'Open' })).toBeTruthy();
});

test('Shared with you reads again when the window regains focus after the list has gone stale', async () => {
  const shell = await openShellWithSharedFilesRead();
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  const before = sharedFileReads();
  const launchPlan = {
    id: SHARED_DOCUMENT_ID,
    brainId: LAUNCH.brainId,
    title: 'launch-plan',
    sharedBy: { userId: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
    etag: '"grant_1"',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspace: ACME,
    url: 'https://example.com/acme/private-plans/~/launch-plan',
  };
  shell.settings.sharedFilePages = [[launchPlan]];
  await queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey.includes('shared-files'),
    refetchType: 'none',
  });
  onTestFinished(() => focusManager.setFocused(undefined));

  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });

  await waitFor(() =>
    expect(sharedFilesQuery()?.state.data).toEqual({
      items: [launchPlan],
    }),
  );
  expect(sharedFileReads()).toBe(before + 1);
});

test('Shared with you does not reread on a feed poll with no file shared', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(0));
  await settled();
  const before = sharedFileReads();

  await shell.poll(mention('kim'));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex mentioned you in Q3 plan'));
  await settled();
  expect(sharedFileReads()).toBe(before);
});
