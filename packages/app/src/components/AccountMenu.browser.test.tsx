import { OFFLINE_SHELL_CACHE_NAME } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type CloudAccountRef,
  parseCloudBrainId,
  parseCloudServer,
  storageName,
} from '@inkeep/openknowledge-core/names';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { accountStorageScope, cloudAccountRef, thisPageCloudServer } from '@/lib/storage-scope';
import {
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AccountMenu } from './AccountMenu';

const SIGN_OUT_URL = '/auth/sign-out';
const LOGIN_URL = '/projects/12345678-1234-4234-8234-123456789012/login';
const BRAIN_PATH = '/projects/12345678-1234-4234-8234-123456789012/';
const CLOUD_SERVER = thisPageCloudServer();

type Principal = { id: string; displayName: string; displayEmail: string };
const ADA: Principal = {
  id: 'account-ada',
  displayName: 'Ada Lovelace',
  displayEmail: 'ada@example.com',
};
let principal: Principal | null = ADA;

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ principal }),
}));
const { purge, beginSignOut, cleanupToast } = vi.hoisted(() => ({
  purge: vi.fn<(account: CloudAccountRef) => Promise<void>>(),
  beginSignOut: vi.fn(),
  cleanupToast: vi.fn(),
}));
vi.mock('@/comments/comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/comment-draft-repository')>()),
  purgeCommentDraftsForAccount: purge,
}));
vi.mock('@/comments/comment-draft-lifecycle', () => ({ beginCommentDraftSignOut: beginSignOut }));
vi.mock('@/lib/brain-session-ended', async (importOriginal) => ({
  beginBrainSessionSignOut: vi.fn(() => true),
  cancelBrainSessionSignOut: vi.fn(),
  finishRetainedBrainSignOut: vi.fn(),
  leaveDocument: (await importOriginal<typeof import('@/lib/brain-session-ended')>()).leaveDocument,
  navigateAfterBrainSave: async (navigate: () => Promise<unknown>) => navigate(),
}));
vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error') cleanupToast(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  principal = ADA;
  installClients(
    createWebClients({
      cloudServer: CLOUD_SERVER,
      onSignedIn: () => {},
    }),
  );
  setControlPlaneLinks({
    workspaceId: 'test-workspace',
    signOutUrl: SIGN_OUT_URL,
    loginUrl: LOGIN_URL,
  });
  purge.mockReset().mockResolvedValue(undefined);
  beginSignOut.mockClear();
  cleanupToast.mockClear();
  fetchMock.mockReset().mockResolvedValue(new Response('{"success":true}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const runnerUrl = location.href;
  history.replaceState(history.state, '', BRAIN_PATH);
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  setControlPlaneLinks(null);
});

async function openMenu(): Promise<void> {
  await userEvent.click(screen.getByTestId('account-menu-trigger'));
}

async function signOutFromMenu(): Promise<void> {
  await openMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
}

function toastMessages(): unknown[] {
  return cleanupToast.mock.calls.map(([message]) => message);
}

test.each([
  ['a display name', ADA, 'Ada Lovelace', 'AAda Lovelace', 'Ada Lovelaceada@example.com'],
  [
    'only an email',
    { id: 'account-ada', displayName: '', displayEmail: 'ada@example.com' },
    'ada@example.com',
    'Aada@example.com',
    'ada@example.com',
  ],
] as const)(
  'the trigger and the open menu name a principal with %s',
  async (_label, signedIn, name, triggerText, label) => {
    principal = signedIn;
    renderWithI18n(<AccountMenu />);
    const trigger = screen.getByTestId('account-menu-trigger');
    expect(trigger.textContent).toBe(triggerText);
    expect(trigger.getAttribute('aria-label')).toBe(`Account menu for ${name}`);

    await openMenu();
    const menu = await screen.findByRole('menu');
    expect(menu.textContent?.startsWith(label)).toBe(true);
  },
);

const PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test("the trigger shows the signed-in person's profile picture in place of the initial", async () => {
  principal = { ...ADA, displayImage: PICTURE };
  renderWithI18n(<AccountMenu />);
  const trigger = screen.getByTestId('account-menu-trigger');

  await vi.waitFor(() => expect(trigger.querySelector('img')).not.toBeNull());
  expect(trigger.querySelector('img')?.getAttribute('src')).toBe(PICTURE);
  expect(trigger.textContent).toBe('Ada Lovelace');
});

test('the menu offers Billing as an anchor to the workspace billing settings by id', async () => {
  renderWithI18n(<AccountMenu />);
  await openMenu();

  const billingItem = await screen.findByRole('menuitem', { name: 'Billing' });
  expect(billingItem.tagName).toBe('A');
  expect(billingItem.getAttribute('href')).toBe(
    `${location.origin}/~/workspaces/test-workspace/settings/billing`,
  );
  expect(billingItem.getAttribute('target')).toBe('_blank');
  expect(billingItem.getAttribute('rel')).toBe('noopener noreferrer');
});

test('signing out posts one account request with an empty JSON body, then lands on /', async () => {
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();

  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
  expect(fetchMock).toHaveBeenCalledWith('/auth/sign-out', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: expect.any(AbortSignal),
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("sign out lands only once this browser's offline brain pages are deleted", async () => {
  const savedPages = new Set([OFFLINE_SHELL_CACHE_NAME, 'ok-offline-assets-v1']);
  const pagesReleased = Promise.withResolvers<void>();
  const deleting = Promise.withResolvers<void>();
  vi.stubGlobal('caches', {
    delete: async (name: string) => {
      deleting.resolve();
      await pagesReleased.promise;
      return savedPages.delete(name);
    },
  });
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(SIGN_OUT_URL, expect.anything()));
  await deleting.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(navigations.all).toEqual([]);

  pagesReleased.resolve();
  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
  expect([...savedPages]).toEqual(['ok-offline-assets-v1']);
});

test('an unreachable control plane reports failure without claiming a sign-out or clearing drafts', async () => {
  fetchMock.mockRejectedValue(new TypeError('offline'));
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();

  await vi.waitFor(() => expect(toastMessages()).toEqual(['Connection error — try again']));
  expect(navigations.all).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(beginSignOut).not.toHaveBeenCalled();
  expect(purge).not.toHaveBeenCalled();
});

test.each([
  ['invalid JSON', 'not-json', 200],
  ['a failed response', '{"unreachable":[]}', 503],
])(
  'browser sign-out answered with %s reports an unconfirmed sign-out',
  async (_name, body, status) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status }));
    const navigations = recordDocumentNavigations();
    renderWithI18n(<AccountMenu />);
    await signOutFromMenu();

    await vi.waitFor(() => expect(toastMessages()).toEqual(['Connection error — try again']));
    expect(navigations.all).toEqual([]);
  },
);

test('an already-ended account session still lands on the signed-out page', async () => {
  fetchMock.mockResolvedValueOnce(new Response('Project authentication required', { status: 401 }));
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();

  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(cleanupToast).not.toHaveBeenCalled();
  expect(purge).toHaveBeenCalledWith(cloudAccountRef('account-ada'));
});

test('a browser sign-out that never answers fails at its deadline without ending the brain session', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal);
  fetchMock.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }),
  );
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  expect(cleanupToast).not.toHaveBeenCalled();

  deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));

  await vi.waitFor(() => expect(toastMessages()).toEqual(['Connection error — try again']));
  expect(navigations.all).toEqual([]);
  expect(fetchMock).toHaveBeenCalledOnce();
});

test.each([
  ['links, a cloud project and a principal', () => {}, true],
  ['no account links', () => setControlPlaneLinks(null), false],
  ['a page outside a cloud project', () => history.replaceState(history.state, '', '/'), false],
  [
    'no principal yet',
    () => {
      principal = null;
    },
    false,
  ],
] as const)('with %s, the menu renders only when it can sign out', (_label, arrange, shown) => {
  arrange();
  const { container } = renderWithI18n(<AccountMenu />);
  expect(screen.queryByTestId('account-menu-trigger') !== null).toBe(shown);
  if (!shown) expect(container.innerHTML).toBe('');
});

test("sign out deletes this account's comment drafts and keeps another account's", async () => {
  const store = await vi.importActual<typeof import('@/comments/comment-draft-repository')>(
    '@/comments/comment-draft-repository',
  );
  purge.mockImplementation(store.purgeCommentDraftsForAccount);
  const workspaceId = crypto.randomUUID();
  const scopeOf = (principalId: string) => ({
    backendId: cloudAccountRef(principalId).server,
    brainKey: workspaceId,
    principalId,
  });
  const bodies = async (principalId: string) =>
    (await store.listCommentDrafts(await store.openCommentDraftSession(scopeOf(principalId)))).map(
      (record) => record.value.body,
    );
  for (const principalId of ['account-ada', 'account-grace']) {
    const session = await store.openCommentDraftSession(scopeOf(principalId));
    await store.saveCommentDraft(
      session,
      {
        id: crypto.randomUUID(),
        kind: 'reply',
        docId: 'doc-id',
        threadId: 'thread',
        value: { body: `draft of ${principalId}`, mentions: [] },
      },
      null,
    );
  }
  expect(await bodies('account-ada')).toEqual(['draft of account-ada']);
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();

  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
  expect(beginSignOut).toHaveBeenCalledOnce();
  expect(await bodies('account-ada')).toEqual([]);
  expect(await bodies('account-grace')).toEqual(['draft of account-grace']);
});

function peopleCacheOf(accountId: string): string {
  const name = storageName('cache-v1:cloud-catalog:1', accountStorageScope(accountId));
  if (name === undefined) throw new Error('the fixture account was refused');
  return name;
}

const SIGNED_OUT_CACHE = peopleCacheOf('account-ada');
const OTHER_ACCOUNT_CACHE = peopleCacheOf('account-grace');

function remainingKeys(): string[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '')
    .filter((key) => key !== '')
    .sort();
}

test.each([
  ['succeeds', false, [OTHER_ACCOUNT_CACHE, 'ok-omnibar-recents-v1'].sort()],
  ['fails', true, [SIGNED_OUT_CACHE, OTHER_ACCOUNT_CACHE, 'ok-omnibar-recents-v1'].sort()],
] as const)(
  'a sign-out that %s leaves the cached people lists accordingly',
  async (_label, offline, remaining) => {
    localStorage.clear();
    resetPageAccountForTests();
    bindPageAccount('account-ada');
    for (const key of [SIGNED_OUT_CACHE, OTHER_ACCOUNT_CACHE])
      localStorage.setItem(key, '{"savedAt":1,"value":[]}');
    localStorage.setItem('ok-omnibar-recents-v1', '[]');
    onTestFinished(() => {
      localStorage.clear();
      resetPageAccountForTests();
    });
    if (offline) fetchMock.mockRejectedValue(new TypeError('offline'));
    const navigations = recordDocumentNavigations();
    renderWithI18n(<AccountMenu />);
    await signOutFromMenu();

    await vi.waitFor(() =>
      offline
        ? expect(toastMessages()).toEqual(['Connection error — try again'])
        : expect(navigations.urls()).toEqual([resolvedHref('/')]),
    );
    expect(remainingKeys()).toEqual(remaining);
  },
);

test('a failed draft cleanup does not prevent the sign-out', async () => {
  purge.mockRejectedValueOnce(new Error('storage unavailable'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();

  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('pending cleanup does not delay the authentication requests', async () => {
  const { promise, resolve: finish } = Promise.withResolvers<void>();
  purge.mockReturnValueOnce(promise);
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();

  await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(navigations.all).toEqual([]);
  finish();
  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
});

test('a draft cleanup that never settles still lets the sign-out land once its wait ends', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  purge.mockReturnValueOnce(new Promise<void>(() => {}));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const navigations = recordDocumentNavigations();
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();
  await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());
  expect(navigations.all).toEqual([]);

  await vi.runOnlyPendingTimersAsync();

  await vi.waitFor(() => expect(navigations.urls()).toEqual([resolvedHref('/')]));
});

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LINKS = {
  workspaceId: 'ws',
  signOutUrl: '/projects/12345678-1234-4234-8234-123456789012/auth/sign-out',
  loginUrl: '/projects/12345678-1234-4234-8234-123456789012/login',
};

function installDesktopBillingBridge() {
  const openExternal = vi.fn(async () => {});
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'linux',
      config: {},
      shell: { openExternal },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: ADA.id },
      workspaceId: 'ws',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Notes',
  });
  setControlPlaneLinks(LINKS);
  return openExternal;
}

test('the billing link opens the workspace billing settings on the Cloud origin in the system browser', async () => {
  const openExternal = installDesktopBillingBridge();
  renderWithI18n(<AccountMenu />);
  await openMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Billing' }));

  expect(openExternal).toHaveBeenCalledWith(
    'https://ok.example.com/~/workspaces/ws/settings/billing',
  );
});

test.each(['ada@example.com', '  ADA@EXAMPLE.COM  ', 'Ada Lovelace'])(
  'shows the account email once inside the menu for name %s',
  async (displayName) => {
    principal = { ...ADA, displayName };
    renderWithI18n(<AccountMenu />);
    await openMenu();
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByText(/ada@example\.com/i)).toHaveLength(1);
    if (displayName === 'Ada Lovelace') {
      expect(within(menu).getByText(displayName)).toBeVisible();
    }
  },
);
