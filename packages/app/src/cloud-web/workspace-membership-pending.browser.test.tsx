import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { focusManager, notifyManager } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { activeTrialEnd } from '@/settings/sections/billing-view';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { sidebarBrainRowLocator } from './shell-brain-tree.test-helper';
import { shellQueries } from './shell-data';
import { SETTING_UP_POLL_AFTER_FAILURE_MS, SETTING_UP_POLL_MS } from './workspace-home-state';

const WORKSPACE = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  members: [
    {
      userId: 'user_robin',
      name: 'Robin Chen',
      email: 'robin@example.test',
      role: 'member',
      status: 'active',
      removedAt: null,
    },
  ],
} as const satisfies SettingsApiWorkspaceSeed;
const BRAIN = {
  workspaceId: WORKSPACE.workspaceId,
  brainId: 'b0000019-0000-4000-8000-000000000000',
  name: 'Handbook',
  alias: 'handbook',
  audience: 'restricted',
  role: 'editor',
} as const;
const HOME = '/acme';
const MEMBERS = '/acme/~/settings/members';
const GENERAL = '/acme/~/settings/general';
const PENDING = /permission change is still being applied/i;
const PERSON = WORKSPACE.members[0].name;
const RESTORING = /Restoring brains/;
const FAILED = /Brains couldn't be loaded\./;

afterEach(() => {
  try {
    cleanupCloudWeb();
  } finally {
    vi.useRealTimers();
  }
});

async function desktopViewport() {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 850);
}

const SETTLED_ROLE = { owner: 'owner', admin: 'member', member: 'admin' } as const;

function reopenBrains(fake: SettingsApiFake) {
  for (const [brainId, state] of fake.brains)
    fake.brains.set(brainId, { ...state, brain: { ...state.brain, status: 'reopening' } });
}

function finishReopening(fake: SettingsApiFake) {
  for (const [brainId, state] of fake.brains)
    fake.brains.set(brainId, { ...state, brain: { ...state.brain, status: 'ready' } });
}

function openPending(
  path: string,
  actor: keyof typeof SETTLED_ROLE,
  {
    reopening = false,
    keepBrains = false,
    prepare,
  }: {
    readonly reopening?: boolean;
    readonly keepBrains?: boolean;
    readonly prepare?: (fake: SettingsApiFake) => void;
  } = {},
) {
  const changed = actor !== 'owner';
  const pending = workspaceCapabilities(
    workspaceCapabilityInputs({
      membershipChangeUnsettled: true,
      billingConfigured: false,
      permissions: changed
        ? { membership: 'pending' }
        : { membership: 'applied', granted: new Set(['can_view_admin']) },
    }),
  );
  let settle: () => void;
  const shell = renderCloudWebAt(
    path,
    {
      workspaces: [{ ...WORKSPACE, role: SETTLED_ROLE[actor] }],
      brains: [BRAIN],
    },
    undefined,
    (fake: SettingsApiFake) => {
      const settled = fake.workspaces;
      fake.workspaces = settled.map((entry) => ({ ...entry, role: actor, ...pending }));
      if (reopening) reopenBrains(fake);
      const brainsList = new Map(fake.brains);
      if (changed && !reopening && !keepBrains) fake.brains.clear();
      const releaseDirectory = changed
        ? fake.failEvery('workspaces.members.list', {
            status: 503,
            data: { reason: 'membership_pending', retryable: true },
          })
        : undefined;
      settle = () => {
        fake.workspaces = settled;
        for (const [id, project] of brainsList) fake.brains.set(id, project);
        releaseDirectory?.();
      };
      prepare?.(fake);
    },
  );
  return { ...shell, settle: () => settle() };
}

const PAGES = [
  {
    name: 'Home',
    path: HOME,
    actor: 'member',
    prior: /shared with you here yet/i,
    restored: BRAIN.name,
  },
  {
    name: 'Members',
    path: MEMBERS,
    actor: 'member',
    prior: /section couldn't be loaded/i,
    restored: PERSON,
  },
  {
    name: 'General',
    path: GENERAL,
    actor: 'owner',
    prior: /don't have access to this page/i,
    restored: 'Workspace details',
  },
] as const;

test.each(PAGES)('$name explains the pending membership change', async ({ path, actor, prior }) => {
  await desktopViewport();
  const shell = openPending(path, actor);
  await shell.shownAt(path);
  const main = page.getByRole('main');
  await expect
    .element(main)
    .toMatchTextContent(new RegExp(`${PENDING.source}|${prior.source}`, 'i'));
  const message = screen.getByRole('main').innerText;
  expect(message).toMatch(PENDING);
  expect(message).not.toMatch(prior);
});

test.each(PAGES)(
  '$name recovers on the open page when membership settles',
  async ({ path, actor, prior, restored }) => {
    await desktopViewport();
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const shell = openPending(path, actor);
    const renderedMain = async () => {
      await act(async () => {
        await vi.advanceTimersToNextTimerAsync();
      });
      return screen.queryByRole('main')?.innerText ?? '';
    };
    await expect.poll(renderedMain).toMatch(new RegExp(`${PENDING.source}|${prior.source}`, 'i'));
    shell.settle();
    await expect.poll(renderedMain).toContain(restored);
    expect(screen.getByRole('main').innerText).not.toMatch(PENDING);
    if (path === HOME) await expect.element(sidebarBrainRowLocator(BRAIN.name)).toBeVisible();
  },
);

test('a hidden Members tab stops rereading the workspace list while only the membership change is pending and resumes when shown', async () => {
  await desktopViewport();
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  onTestFinished(() => focusManager.setFocused(undefined));
  const shell = openPending(MEMBERS, 'member');
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces();
  const listReads = () =>
    shell.fake.requests.filter((request) => request.operation === 'workspaces.list').length;
  const listFetchStatus = () => queryClient.getQueryState(queryKey)?.fetchStatus;
  const listedWorkspace = () =>
    queryClient.getQueryData(queryKey)?.items.find((entry) => entry.id === WORKSPACE.workspaceId);
  const mainText = async () => {
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    return screen.queryByRole('main')?.innerText ?? '';
  };
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  await expect.poll(mainText).toMatch(PENDING);
  expect(listedWorkspace()?.capabilities.viewAdmin.reasons).toContain('membership_pending');
  expect(activeTrialEnd(listedWorkspace()?.trial)).toBeNull();
  expect(listedWorkspace()?.capabilities.createBrains.reasons).not.toContain('workspace_read_only');

  await expect.poll(listFetchStatus).toBe('idle');
  const beforeShownInterval = listReads();
  await advance(SETTING_UP_POLL_MS);
  await expect.poll(listReads).toBeGreaterThan(beforeShownInterval);
  await expect.poll(listFetchStatus).toBe('idle');

  act(() => focusManager.setFocused(false));
  const hiddenFrom = listReads();
  await advance(5 * SETTING_UP_POLL_MS);
  await expect.poll(listFetchStatus).toBe('idle');
  expect(listReads(), 'workspace-list reads while the tab was hidden').toBe(hiddenFrom);
  expect(screen.getByRole('main').innerText).toMatch(PENDING);

  act(() => focusManager.setFocused(true));
  await expect.poll(listFetchStatus).toBe('idle');
  const shownAgainFrom = listReads();
  await advance(SETTING_UP_POLL_MS);
  await expect.poll(listReads).toBeGreaterThan(shownAgainFrom);
});

test('Home and its sidebar keep the membership wait after a failed refresh of an empty list and recover in place', async () => {
  await desktopViewport();
  const shell = openPending(HOME, 'member');
  const main = page.getByRole('main');
  const notice = main.getByText(PENDING);
  await expect.element(notice).toBeVisible();
  await expect
    .element(
      page.getByRole('navigation', { name: 'Workspace' }).getByText('Brains', { exact: true }),
    )
    .toBeVisible();

  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(WORKSPACE.workspaceId);
  const read = () => queryClient.getQueryState(queryKey);
  await expect.poll(read).toMatchObject({
    status: 'success',
    fetchStatus: 'idle',
    data: { items: [] },
  });

  const restoreReads = shell.fake.failEvery('brains.list', { status: 503 });
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey, exact: true });
    await new Promise<void>((resolve) => notifyManager.schedule(resolve));
  });
  expect(read()).toMatchObject({ status: 'error', fetchStatus: 'idle', data: { items: [] } });
  expect.soft(screen.getByRole('main').innerText).toMatch(PENDING);
  const sidebar = within(screen.getByRole('navigation', { name: 'Workspace' }));
  expect(sidebar.getByText('Brains', { exact: true })).toBeVisible();
  expect(sidebar.queryByText("Brains couldn't be loaded.")).toBeNull();
  expect(sidebar.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(sidebar.queryByText(/No brains yet/i)).toBeNull();

  restoreReads();
  shell.settle();
  await expect.element(main.getByRole('link', { name: BRAIN.name })).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
  await expect.element(sidebarBrainRowLocator(BRAIN.name)).toBeVisible();
  expect(shell.router.state.resolvedLocation?.pathname).toBe(HOME);
});

test('client contract with synthetic replies: Home keeps a cached restore status when a membership settlement cannot read the brain list, and lists the brains once they reopen', async () => {
  await desktopViewport();
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const shell = openPending(HOME, 'member', { reopening: true });
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(WORKSPACE.workspaceId);
  const afterNextTimer = async <T,>(read: () => T) => {
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    return read();
  };
  const mainText = () => screen.queryByRole('main')?.innerText ?? '';

  await expect
    .poll(() => afterNextTimer(() => queryClient.getQueryData(queryKey)))
    .toMatchObject({ items: [], reopening: true });
  await expect.poll(() => afterNextTimer(mainText)).toMatch(PENDING);

  const restoreReads = shell.fake.failEvery('brains.list', { status: 503 });
  shell.settle();
  await expect
    .poll(() => afterNextTimer(mainText))
    .toMatch(new RegExp(`${RESTORING.source}|${FAILED.source}`));
  expect(queryClient.getQueryState(queryKey)?.status).toBe('error');
  expect(mainText()).toMatch(RESTORING);
  expect(mainText()).not.toMatch(FAILED);
  expect(within(screen.getByRole('main')).queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(mainText()).not.toMatch(PENDING);

  restoreReads();
  finishReopening(shell.fake);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SETTING_UP_POLL_AFTER_FAILURE_MS);
  });
  await expect.poll(() => afterNextTimer(mainText)).toContain(BRAIN.name);
  expect(mainText()).not.toMatch(RESTORING);
  await expect
    .element(page.getByRole('main').getByRole('link', { name: BRAIN.name }))
    .toBeVisible();
  await expect.element(sidebarBrainRowLocator(BRAIN.name)).toBeVisible();
  expect(shell.router.state.resolvedLocation?.pathname).toBe(HOME);
});

test('Home lists the brains after the change settled while the person was on Members', async () => {
  await desktopViewport();
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const shell = openPending(HOME, 'member');
  const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
  const brainsList = queries.brains(WORKSPACE.workspaceId);
  const afterNextTimer = async <T,>(read: () => T) => {
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    return read();
  };
  const mainText = () => screen.queryByRole('main')?.innerText ?? '';
  const shownPath = () => shell.router.state.resolvedLocation?.pathname;
  const listedMembershipPending = () =>
    queryClient
      .getQueryData(queries.workspaces().queryKey)
      ?.items.find((entry) => entry.id === WORKSPACE.workspaceId)
      ?.capabilities.viewAdmin.reasons.includes('membership_pending');

  await expect.poll(() => afterNextTimer(mainText)).toMatch(PENDING);
  expect(listedMembershipPending()).toBe(true);
  const provisional = queryClient.getQueryState(brainsList.queryKey);
  assert(provisional !== undefined);
  expect(provisional.data?.items).toEqual([]);

  act(() => shell.router.history.push(MEMBERS));
  await expect.poll(() => afterNextTimer(shownPath)).toBe(MEMBERS);
  await expect.element(page.getByRole('link', { name: 'Back to app', exact: true })).toBeVisible();
  expect(queryClient.getQueryData(brainsList.queryKey)?.items).toEqual([]);

  shell.settle();
  await expect.poll(() => afterNextTimer(listedMembershipPending)).toBe(false);
  await expect.poll(() => afterNextTimer(mainText)).toContain(PERSON);
  expect(mainText()).not.toMatch(PENDING);

  const { staleTime } = brainsList;
  assert(typeof staleTime === 'number');
  expect(Date.now() - provisional.dataUpdatedAt).toBeLessThan(staleTime);
  act(() => shell.router.history.push(HOME));
  await expect.poll(() => afterNextTimer(shownPath)).toBe(HOME);
  await expect.poll(() => afterNextTimer(mainText)).toContain(BRAIN.name);
  expect(mainText()).not.toMatch(PENDING);
  await expect.element(sidebarBrainRowLocator(BRAIN.name)).toBeVisible();
});

test('Home lists the brains when the person first opened Members and the change settled there', async () => {
  await desktopViewport();
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const shell = openPending(MEMBERS, 'member');
  const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
  const brainsList = queries.brains(WORKSPACE.workspaceId);
  const afterNextTimer = async <T,>(read: () => T) => {
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    return read();
  };
  const mainText = () => screen.queryByRole('main')?.innerText ?? '';
  const shownPath = () => shell.router.state.resolvedLocation?.pathname;
  const listedMembershipPending = () =>
    queryClient
      .getQueryData(queries.workspaces().queryKey)
      ?.items.find((entry) => entry.id === WORKSPACE.workspaceId)
      ?.capabilities.viewAdmin.reasons.includes('membership_pending');
  const listedBrains = () => queryClient.getQueryData(brainsList.queryKey)?.items;

  await expect.poll(() => afterNextTimer(mainText)).toMatch(PENDING);
  expect(shownPath()).toBe(MEMBERS);
  await expect.element(page.getByRole('link', { name: 'Back to app', exact: true })).toBeVisible();
  expect(listedMembershipPending()).toBe(true);
  await expect.poll(() => afterNextTimer(listedBrains)).toEqual([]);
  const provisional = queryClient.getQueryState(brainsList.queryKey);
  assert(provisional !== undefined);

  shell.settle();
  await expect.poll(() => afterNextTimer(listedMembershipPending)).toBe(false);
  await expect.poll(() => afterNextTimer(mainText)).toContain(PERSON);
  expect(mainText()).not.toMatch(PENDING);
  expect(shownPath()).toBe(MEMBERS);

  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Search', exact: true });
  await expect
    .poll(() => afterNextTimer(() => palette.getByRole('combobox').query()))
    .toBeInstanceOf(HTMLInputElement);
  const openBrainRows = () =>
    palette
      .getByRole('group', { name: 'Open brain', exact: true })
      .getByRole('option')
      .elements()
      .map((option) => option.textContent);
  await expect
    .poll(() => afterNextTimer(openBrainRows))
    .toContainEqual(expect.stringContaining(BRAIN.name));
  expect(shownPath()).toBe(MEMBERS);
  const { staleTime } = brainsList;
  assert(typeof staleTime === 'number');
  expect(Date.now() - provisional.dataUpdatedAt).toBeLessThan(staleTime);
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => afterNextTimer(() => palette.query())).toBeNull();

  act(() => shell.router.history.push(HOME));
  await expect.poll(() => afterNextTimer(shownPath)).toBe(HOME);
  await expect.poll(() => afterNextTimer(mainText)).toContain(BRAIN.name);
  expect(mainText()).not.toMatch(PENDING);
  await expect.element(sidebarBrainRowLocator(BRAIN.name)).toBeVisible();
});

test('Home keeps keyboard focus on its heading after Back to app during a membership change when the first brain read fails while shared files load', async () => {
  await desktopViewport();
  let brainRead: ReturnType<SettingsApiFake['hold']> | undefined;
  let sharedFilesRead: ReturnType<SettingsApiFake['hold']> | undefined;
  const shell = openPending(MEMBERS, 'member', {
    prepare: (fake) => {
      brainRead = fake.hold('brains.list', { phase: 'request' });
      sharedFilesRead = fake.hold('me.sharedDocuments.list', { phase: 'request' });
    },
  });
  assert(brainRead !== undefined && sharedFilesRead !== undefined);
  const heldBrainRead = brainRead;
  const heldSharedFilesRead = sharedFilesRead;
  onTestFinished(heldBrainRead.release);
  onTestFinished(heldSharedFilesRead.release);
  const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
  const brainList = () =>
    queryClient
      .getQueryCache()
      .find({ queryKey: queries.brains(WORKSPACE.workspaceId).queryKey, exact: true });
  const sharedFiles = () =>
    queryClient.getQueryCache().find({ queryKey: queries.sharedFiles().queryKey, exact: true });
  const flushNotifications = () => new Promise<void>((resolve) => notifyManager.schedule(resolve));
  const main = page.getByRole('main');
  const expectHomeHeadingFocused = (phase: string) => {
    const heading = within(screen.getByRole('main')).getByRole('heading', { level: 1 });
    expect(
      document.activeElement === heading,
      `${phase}: focus is on ${document.activeElement?.tagName ?? 'nothing'}`,
    ).toBe(true);
  };

  await shell.shownAt(MEMBERS);
  await expect.element(main).toMatchTextContent(PENDING);
  const back = page.getByRole('link', { name: 'Back to app', exact: true });
  await expect.element(back).toBeVisible();
  back.element().focus();
  await expect.element(back).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await shell.shownAt(HOME);
  await Promise.all([heldBrainRead.reached, heldSharedFilesRead.reached]);
  await expect.element(main.getByText(PENDING)).toBeVisible();
  await expect.element(main.getByRole('heading', { level: 1 })).toHaveFocus();
  expect(brainList()?.state).toMatchObject({ data: undefined, fetchStatus: 'fetching' });
  expect(sharedFiles()?.state).toMatchObject({ data: undefined, fetchStatus: 'fetching' });

  const brainAnswer = brainList()?.promise;
  assert(brainAnswer !== undefined);
  const restoreReads = shell.fake.failEvery('brains.list', { status: 503 });
  onTestFinished(restoreReads);
  await act(async () => {
    heldBrainRead.release();
    await Promise.allSettled([brainAnswer]);
    await flushNotifications();
  });
  expect(brainList()?.state).toMatchObject({
    status: 'error',
    data: undefined,
    fetchStatus: 'idle',
  });
  expect(sharedFiles()?.state).toMatchObject({ data: undefined, fetchStatus: 'fetching' });
  expectHomeHeadingFocused('after the first brain read failed while shared files load');
  await expect.element(main.getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(sharedFiles()?.state).toMatchObject({ data: undefined, fetchStatus: 'fetching' });
  expectHomeHeadingFocused('after Home offered Try again while shared files load');

  const sharedFilesAnswer = sharedFiles()?.promise;
  assert(sharedFilesAnswer !== undefined);
  await act(async () => {
    heldSharedFilesRead.release();
    await Promise.allSettled([sharedFilesAnswer]);
    await flushNotifications();
  });
  expect(sharedFiles()?.state.status).toBe('success');
  await expect.element(main.getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(screen.getByRole('main').innerText).toMatch(FAILED);
  expectHomeHeadingFocused('after shared files loaded and Home offered Try again');
  expect(shell.router.state.resolvedLocation?.pathname).toBe(HOME);
});

test('Home keeps the brains it listed during a membership change, and the focus on them, when the change settles while shared files load', async () => {
  await desktopViewport();
  let sharedFilesRead: ReturnType<SettingsApiFake['hold']> | undefined;
  const shell = openPending(HOME, 'member', {
    keepBrains: true,
    prepare: (fake) => {
      sharedFilesRead = fake.hold('me.sharedDocuments.list', { phase: 'request' });
    },
  });
  assert(sharedFilesRead !== undefined);
  const heldSharedFilesRead = sharedFilesRead;
  onTestFinished(heldSharedFilesRead.release);
  const queries = shellQueries(SETTINGS_API_ACCOUNT.userId);
  const brainList = () =>
    queryClient
      .getQueryCache()
      .find({ queryKey: queries.brains(WORKSPACE.workspaceId).queryKey, exact: true });
  const sharedFiles = () =>
    queryClient.getQueryCache().find({ queryKey: queries.sharedFiles().queryKey, exact: true });
  const flushNotifications = () => new Promise<void>((resolve) => notifyManager.schedule(resolve));

  await shell.shownAt(HOME);
  await heldSharedFilesRead.reached;
  const brainLink = page.getByRole('main').getByRole('link', { name: BRAIN.name });
  await expect.element(brainLink).toBeVisible();
  await expect.poll(() => brainList()?.state.fetchStatus).toBe('idle');
  const link = brainLink.element();
  assert(link instanceof HTMLElement);
  const heading = within(screen.getByRole('main')).getByRole('heading', { level: 1 });
  link.focus();
  await expect.element(brainLink).toHaveFocus();

  const settlementRead = shell.fake.hold('brains.list', { phase: 'request' });
  onTestFinished(settlementRead.release);
  shell.settle();
  await settlementRead.reached;
  const settlementAnswer = brainList()?.promise;
  assert(settlementAnswer !== undefined);
  await act(async () => {
    settlementRead.release();
    await Promise.allSettled([settlementAnswer]);
    await flushNotifications();
  });
  expect(brainList()?.state).toMatchObject({ status: 'success', fetchStatus: 'idle' });
  expect(sharedFiles()?.state).toMatchObject({ data: undefined, fetchStatus: 'fetching' });
  await act(async () => {
    await flushNotifications();
  });

  expect(link.isConnected, 'the brain link Home listed before the change settled').toBe(true);
  expect(
    document.activeElement === link,
    `focus is on ${document.activeElement?.tagName ?? 'nothing'}`,
  ).toBe(true);
  expect(within(screen.getByRole('main')).getByRole('heading', { level: 1 })).toBe(heading);
  expect(shell.router.state.resolvedLocation?.pathname).toBe(HOME);
});

test('the open Home sidebar does not call an unresolved brain list empty', async () => {
  await desktopViewport();
  const shell = openPending(HOME, 'member');
  await shell.shownAt(HOME);
  const nav = page.getByRole('navigation', { name: 'Workspace' });
  await expect.element(nav.getByText('Brains', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('main')).toMatchTextContent(PENDING);
  await expect
    .poll(
      () =>
        queryClient.getQueryData(
          shellQueries(SETTINGS_API_ACCOUNT.userId).brains(WORKSPACE.workspaceId).queryKey,
        )?.items.length,
    )
    .toBe(0);
  await act(async () => {});
  expect(screen.getByRole('navigation', { name: 'Workspace' }).innerText).not.toMatch(
    /No brains yet/i,
  );
});

test('an Owner can reach General from Members during another membership change', async () => {
  await desktopViewport();
  const shell = openPending(MEMBERS, 'owner');
  await shell.shownAt(MEMBERS);
  await expect
    .element(page.getByRole('table', { name: 'Members' }).getByText(PERSON))
    .toBeVisible();
  const nav = within(screen.getByRole('navigation', { name: 'Workspace' }));
  expect(nav.getByRole('link', { name: 'Members', exact: true })).toBeVisible();
  expect(nav.getAllByRole('link').map((link) => link.getAttribute('href'))).toContain(GENERAL);
  const general = page.getByRole('link', { name: 'General', exact: true });
  await general.click();
  await shell.shownAt(GENERAL);
  await expect.element(page.getByRole('main')).toMatchTextContent(PENDING);
});

test('an Owner still sees readable brains on Home during another membership change', async () => {
  await desktopViewport();
  const shell = openPending(HOME, 'owner');
  await shell.shownAt(HOME);
  await expect.element(page.getByRole('main').getByText(BRAIN.name, { exact: true })).toBeVisible();
  await expect.element(sidebarBrainRowLocator(BRAIN.name)).toBeVisible();
});

test('an Owner still reads the directory during another membership change', async () => {
  await desktopViewport();
  const shell = openPending(MEMBERS, 'owner');
  await shell.shownAt(MEMBERS);
  await expect
    .element(page.getByRole('table', { name: 'Members' }).getByText(PERSON))
    .toBeVisible();
});

test('a settled Member sees the role explanation at the direct General address', async () => {
  const shell = renderCloudWebAt(GENERAL, { workspaces: [{ ...WORKSPACE, role: 'member' }] });
  await shell.shownAt(GENERAL);
  await expect
    .element(page.getByRole('main'))
    .toMatchTextContent(/your role in Acme doesn't include this page/i);
});

test('an ordinary directory failure still offers retry', async () => {
  const shell = renderCloudWebAt(
    MEMBERS,
    { workspaces: [{ ...WORKSPACE, role: 'member' }] },
    undefined,
    (fake) => fake.failEvery('workspaces.members.list', { status: 503 }),
  );
  await shell.shownAt(MEMBERS);
  await expect
    .element(page.getByRole('main'))
    .toMatchTextContent("This section couldn't be loaded.");
  expect(within(screen.getByRole('main')).getByRole('button', { name: 'Try again' })).toBeVisible();
});

function pendingMemberCapabilities(whoseChange: 'own' | 'another member') {
  return workspaceCapabilities(
    workspaceCapabilityInputs({
      membershipChangeUnsettled: true,
      billingConfigured: false,
      permissions:
        whoseChange === 'own'
          ? { membership: 'pending' }
          : { membership: 'applied', granted: new Set(['can_create_brains']) },
    }),
  );
}

function openDuringAnotherMembersChange(path: string) {
  return renderCloudWebAt(
    path,
    { workspaces: [{ ...WORKSPACE, role: 'member' }], brainsList: [] },
    undefined,
    (fake) => {
      fake.workspaces = fake.workspaces.map((entry) => ({
        ...entry,
        ...pendingMemberCapabilities('another member'),
      }));
    },
  );
}

test('the directory recovers on the open page when a role change settles as Member', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const { fake, settle } = openPending(MEMBERS, 'admin');
  const directoryText = async () => {
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    return screen.queryByRole('main')?.innerText ?? '';
  };
  await expect
    .poll(directoryText)
    .toMatch(/permission change is still being applied|section couldn't be loaded/i);
  expect(fake.requests.some((request) => request.operation === 'workspaces.members.list')).toBe(
    true,
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(40_000);
  });
  settle();
  await expect.poll(directoryText).toContain(PERSON);
  expect(within(screen.getByRole('table', { name: 'Members' })).getByText(PERSON)).toBeVisible();
});

test('an unaffected Member keeps the ordinary General navigation and direct-page denial', async () => {
  await desktopViewport();
  const shell = openDuringAnotherMembersChange(MEMBERS);
  await shell.shownAt(MEMBERS);
  await expect
    .element(page.getByRole('table', { name: 'Members' }).getByText(PERSON))
    .toBeVisible();
  const nav = within(screen.getByRole('navigation', { name: 'Workspace' }));
  expect(nav.getByRole('link', { name: 'Members', exact: true })).toBeVisible();
  expect(nav.queryByRole('link', { name: 'General', exact: true })).toBeNull();
  act(() => shell.router.history.push(GENERAL));
  await shell.shownAt(GENERAL);
  await expect
    .element(page.getByRole('main'))
    .toMatchTextContent(/your role in Acme doesn't include this page/i);
});

test('switching from a pending workspace shows the other workspace’s own empty Home', async () => {
  const beta = { workspaceId: 'ws_beta', name: 'Beta', alias: 'beta' };
  const destination = '/beta';
  const shell = renderCloudWebAt(
    HOME,
    { workspaces: [{ ...WORKSPACE, role: 'member' }, beta], brainsList: [] },
    undefined,
    (fake) => {
      fake.workspaces = fake.workspaces.map((entry) =>
        entry.id === WORKSPACE.workspaceId
          ? { ...entry, ...pendingMemberCapabilities('own') }
          : entry,
      );
    },
  );
  await shell.shownAt(HOME);
  await expect.element(page.getByRole('main')).toMatchTextContent(PENDING);
  act(() => shell.router.history.push(destination));
  await shell.shownAt(destination);
  await expect
    .poll(() =>
      shell.fake.requests.some(
        (request) =>
          request.operation === 'brains.list' && request.params.workspaceId === beta.workspaceId,
      ),
    )
    .toBe(true);
  await expect.element(page.getByRole('main')).toMatchTextContent(/Welcome to OpenKnowledge/i);
  expect(screen.getByRole('main').innerText).not.toMatch(PENDING);
});
