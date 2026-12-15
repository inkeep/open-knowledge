import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { type StorageScope, storageName } from '@inkeep/openknowledge-core/names';
import type { SignOutAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { TEST_CLOUD_BRAIN_ID } from '@/editor/stored-names.test-helper';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { accountStorageScope, cloudAccountRef, cloudBrainStorageScope } from '@/lib/storage-scope';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

afterEach(async () => {
  try {
    await waitForToastRemovals();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  }
});

function recordPageRequests(): readonly string[] {
  const requests: string[] = [];
  const pageFetch = window.fetch.bind(window);
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (!url.pathname.startsWith('/v1/')) return pageFetch(input, init);
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  return requests;
}

function signedInWithNoWorkspace(endpoint: LocalEndpointStandIn): void {
  answerDesktopAccount(endpoint, () => true);
  endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.settings.get', () => ({ settings: {}, savedThemesInUse: [] }));
}

const NOTHING_PENDING = () => ({ pending: 0, uploading: 0, online: true });

interface Page {
  readonly startAddress: string;
  readonly opener: () => HTMLElement;
  readonly signOut: () => Promise<void>;
}

const PAGES: ReadonlyArray<readonly [string, Page]> = [
  [
    "This page isn't available",
    {
      startAddress: '/~/workspaces/ws_elsewhere',
      opener: () => screen.getByRole('button', { name: 'Sign out' }),
      signOut: async () => {
        await screen.findByRole('heading', { name: "This page isn't available" });
        const signOutButton = await screen.findByRole('button', { name: 'Sign out' });
        expect(screen.queryByRole('button', { name: 'Switch account' })).toBeNull();
        await userEvent.click(signOutButton);
      },
    },
  ],
  [
    'setting up a workspace',
    {
      startAddress: '/setup',
      opener: () => screen.getByTestId('setup-account'),
      signOut: async () => {
        await userEvent.click(await screen.findByTestId('setup-account'));
        const signOutItem = await screen.findByRole('menuitem', { name: 'Sign out' });
        expect(screen.queryByRole('menuitem', { name: 'Switch account' })).toBeNull();
        await userEvent.click(signOutItem);
      },
    },
  ],
];

test.each(PAGES)(
  'on %s, a desktop window signs out through the app and leaves for the start page',
  async (_name, { startAddress, signOut }) => {
    const confirmed = Promise.withResolvers<SignOutAnswer>();
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress,
      prepare: signedInWithNoWorkspace,
      answers: { signOutPending: NOTHING_PENDING, signOut: () => confirmed.promise },
    });
    const pageRequests = recordPageRequests();
    const navigations = catchPageNavigations();

    await signOut();
    await waitFor(() => expect(desktop.bridge.requests.signOut).toEqual([{ pending: 'keep' }]));
    expect(navigations).toEqual([]);

    confirmed.resolve({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false });

    await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
    expect(pageRequests).toEqual([]);
  },
);

function savedAccountNames(accountId: string): readonly string[] {
  const named = (base: string, scope: StorageScope) => {
    const name = storageName(base, scope);
    if (name === undefined) throw new Error(`no storage name for ${base}`);
    return name;
  };
  return [
    ...Object.values(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT).map((base) =>
      named(base, accountStorageScope(accountId)),
    ),
    named(
      ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings,
      cloudBrainStorageScope(cloudAccountRef(accountId), TEST_CLOUD_BRAIN_ID),
    ),
  ];
}

test.each(PAGES)(
  "on %s, a desktop sign-out removes the departing account's saved names and keeps another account's",
  async (_name, { startAddress, signOut }) => {
    await openDesktopWindow({
      windowKind: 'main',
      startAddress,
      prepare: signedInWithNoWorkspace,
      answers: {
        signOutPending: NOTHING_PENDING,
        signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
      },
    });
    const departing = savedAccountNames(SETTINGS_API_ACCOUNT.userId);
    const other = savedAccountNames('usr_another_account');
    onTestFinished(() => {
      for (const name of [...departing, ...other]) localStorage.removeItem(name);
    });
    const seededAt = Date.now();
    const unexpiredCache = JSON.stringify({
      savedAt: seededAt,
      expiresAt: seededAt + 3_600_000,
      value: {},
    });
    for (const name of [...departing, ...other])
      localStorage.setItem(
        name,
        name.endsWith(`:${ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.cache}`)
          ? unexpiredCache
          : '{"sortOrder":"modified"}',
      );
    const navigations = catchPageNavigations();

    await signOut();

    await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
    expect(departing.filter((name) => localStorage.getItem(name) !== null)).toEqual([]);
    expect(other.filter((name) => localStorage.getItem(name) === null)).toEqual([]);
  },
);

test.each(PAGES)(
  'on %s, a sign-out the app refuses keeps the window and offers Try again',
  async (_name, { startAddress, signOut }) => {
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress,
      prepare: signedInWithNoWorkspace,
      answers: {
        signOutPending: NOTHING_PENDING,
        signOut: () => Promise.reject(new Error('The app could not sign out.')),
      },
    });
    const navigations = catchPageNavigations();

    await signOut();

    expect(await screen.findByText("You couldn't be signed out. Try again.")).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(desktop.bridge.requests.signOut).toHaveLength(2));
    expect(navigations).toEqual([]);
  },
);

test("on This page isn't available, the busy desktop Sign out stays focusable and ignores Enter and Space", async () => {
  let pendingAsked = 0;
  const confirmed = Promise.withResolvers<SignOutAnswer>();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/workspaces/ws_elsewhere',
    prepare: signedInWithNoWorkspace,
    answers: {
      signOutPending: () => {
        pendingAsked += 1;
        return NOTHING_PENDING();
      },
      signOut: () => confirmed.promise,
    },
  });
  const navigations = catchPageNavigations();

  await screen.findByRole('heading', { name: "This page isn't available" });
  const signOutButton = await screen.findByRole('button', { name: 'Sign out' });
  await userEvent.click(signOutButton);
  await waitFor(() => expect(desktop.bridge.requests.signOut).toEqual([{ pending: 'keep' }]));
  expect(pendingAsked).toBe(1);
  expect(signOutButton).toHaveAttribute('aria-disabled', 'true');

  signOutButton.focus();
  expect(signOutButton).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard(' ');

  expect(pendingAsked).toBe(1);
  expect(desktop.bridge.requests.signOut).toEqual([{ pending: 'keep' }]);

  confirmed.resolve({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false });
  await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
  expect(pendingAsked).toBe(1);
});

test.each(PAGES)(
  "on %s, a desktop window asks about files still uploading and the person's choice reaches the app",
  async (_name, { startAddress, signOut }) => {
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress,
      prepare: signedInWithNoWorkspace,
      answers: {
        signOutPending: () => ({ pending: 2, uploading: 1, online: true }),
        signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
      },
    });
    const navigations = catchPageNavigations();

    await signOut();
    await userEvent.click(await screen.findByRole('button', { name: 'Discard files' }));

    await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
    expect(desktop.bridge.requests.signOut).toEqual([{ pending: 'discard' }]);
  },
);

test.each(PAGES)(
  'on %s, Stay signed in after the upload warning returns focus to the control that opened it',
  async (_name, { startAddress, opener, signOut }) => {
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startAddress,
      prepare: signedInWithNoWorkspace,
      answers: { signOutPending: () => ({ pending: 2, uploading: 1, online: true }) },
    });
    const navigations = catchPageNavigations();

    await signOut();
    const dialog = await screen.findByRole('alertdialog', {
      name: "Some files haven't finished uploading",
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stay signed in' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await expect.poll(() => document.activeElement).toBe(opener());
    expect(desktop.bridge.requests.signOut).toEqual([]);
    expect(navigations).toEqual([]);
  },
);
