import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { brainScopeFromPath, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { agentCredit, threadIdFor } from '@/notifications/notifications-api.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { presentedBrainAccessAt } from './file-access';
import { sidebarBrainRowLocator } from './shell-brain-tree.test-helper';
import { shellQueries } from './shell-data';
import {
  ACME,
  closeShell,
  LAUNCH,
  mention,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const BRAIN_PATH = '/acme/roadmap';
const ADDRESS = '/acme/roadmap/';
const RENAMED_BRAIN = { name: 'Planning', alias: 'planning' };
const RENAMED_WORKSPACE = { name: 'Northwind', alias: 'northwind' };

beforeEach(() => {
  serveLocalBrainBootstrap();
});

afterEach(async () => {
  try {
    await closeShell();
  } finally {
    switchBrainScope({ brainPath: null });
  }
});

async function openBrainShell() {
  await page.viewport(1280, 800);
  const shell = await openShellAt(ADDRESS);
  await expect
    .poll(() => presentedBrainAccessAt(BRAIN_PATH))
    .toMatchObject({
      kind: 'member',
      brain: { id: ROADMAP.brainId, workspaceId: ACME.workspaceId },
    });
  return shell;
}

function renameBrainOnServer(settings: SettingsApiFake) {
  const brain = settings.brains.get(ROADMAP.brainId);
  if (brain === undefined) throw new Error('The open brain was missing from the fixture');
  brain.brain = { ...brain.brain, ...RENAMED_BRAIN };
}

async function renameBrain(settings: SettingsApiFake) {
  renameBrainOnServer(settings);
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(ACME.workspaceId);
  await act(() => queryClient.invalidateQueries({ queryKey }));
  expect(queryClient.getQueryData(queryKey)?.items).toContainEqual(
    expect.objectContaining({ id: ROADMAP.brainId, ...RENAMED_BRAIN }),
  );
}

async function renameWorkspace(settings: SettingsApiFake) {
  settings.workspaces = settings.workspaces.map((workspace) =>
    workspace.id === ACME.workspaceId ? { ...workspace, ...RENAMED_WORKSPACE } : workspace,
  );
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces();
  await act(() => queryClient.invalidateQueries({ queryKey }));
  expect(queryClient.getQueryData(queryKey)?.items).toContainEqual(
    expect.objectContaining({ id: ACME.workspaceId, ...RENAMED_WORKSPACE }),
  );
}

test.each(['brain', 'workspace'] as const)(
  'the open brain stays selected after its %s is renamed',
  async (renamed) => {
    const { settings, router } = await openBrainShell();
    const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect
      .element(sidebarBrainRowLocator(ROADMAP.name))
      .toHaveAttribute('aria-selected', 'true');

    if (renamed === 'brain') await renameBrain(settings);
    else await renameWorkspace(settings);

    const name = renamed === 'brain' ? RENAMED_BRAIN.name : ROADMAP.name;
    await expect.element(sidebarBrainRowLocator(name)).toHaveAttribute('aria-selected', 'true');
    expect(router.state.location.pathname).toBe(ADDRESS);
  },
);

test('an unrenamed brain keeps its sidebar and inbox when entry is pending and then offline', async () => {
  await page.viewport(1280, 800);
  const shell = await openShellAt('/acme');
  const row = sidebarBrainRowLocator(ROADMAP.name);
  const bell = page.getByTestId('notification-bell');
  await expect.element(row).toBeVisible();
  await expect.element(bell).toBeVisible();

  const access = shell.settings.hold('brains.get', { phase: 'request' });
  onTestFinished(access.release);
  const opening = shell.router.navigate({
    to: '/$workspace/$brain/',
    params: { workspace: ACME.alias, brain: ROADMAP.alias },
  });
  await access.reached;
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' });
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  expect(presentedBrainAccessAt(BRAIN_PATH)).toBeNull();
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  await expect.element(bell).toBeVisible();
  await shell.poll(mention('while-entry-is-pending'));
  await expect
    .element(page.getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' }))
    .toBeVisible();

  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => connection.mockRestore());
  shell.settings.failNext('brains.get', { answer: 'none', applied: false });
  await act(async () => {
    access.release();
    await opening;
  });

  await expect.poll(() => presentedBrainAccessAt(BRAIN_PATH)).toEqual({ kind: 'offline' });
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  await expect.element(bell).toBeVisible();
  await expect
    .element(page.getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' }))
    .toBeVisible();
  expect(shell.router.state.location.pathname).toBe(ADDRESS);
});

test('a renamed workspace keeps its inbox and new notification toasts', async () => {
  const shell = await openBrainShell();
  await expect.element(page.getByTestId('notification-bell')).toBeVisible();

  await renameWorkspace(shell.settings);
  await shell.poll(mention('after-workspace-rename'));

  await expect
    .poll(() => ({
      bell: screen.queryByTestId('notification-bell') !== null,
      toast: shownNoticeCards().some((toast) =>
        toast.textContent?.includes('Alex mentioned you in Q3 plan'),
      ),
    }))
    .toEqual({ bell: true, toast: true });
  expect(shell.router.state.location.pathname).toBe(ADDRESS);
});

test("the person's own agent replying in the renamed open brain does not toast before the window lists it", async () => {
  const { settings, poll } = await openBrainShell();
  await expect.element(page.getByTestId('notification-bell')).toBeVisible();
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(ACME.workspaceId);
  const listing = settings.hold('brains.list', { phase: 'request' });
  onTestFinished(listing.release);
  act(() => {
    void queryClient.resetQueries({ queryKey });
  });
  renameBrainOnServer(settings);
  const ownAgent = agentCredit({ userId: SETTINGS_API_ACCOUNT.userId, name: 'Sam' });

  await poll(
    mention('own-agent-reply', { eventName: 'comment_reply', actor: ownAgent }),
    mention('kim-mention'),
  );
  expect(queryClient.getQueryState(queryKey)).toMatchObject({
    data: undefined,
    fetchStatus: 'fetching',
  });
  act(() => listing.release());

  await expect
    .poll(() =>
      shownNoticeCards().map(
        (shown) => shown.querySelector('[data-slot="notice-title"]')?.textContent,
      ),
    )
    .toEqual(['Alex mentioned you in Q3 plan']);
});

test('a comment notice opens within the renamed brain at its original address', async () => {
  const runnerUrl = location.href;
  const runnerState: unknown = history.state;
  history.replaceState(runnerState, '', ADDRESS);
  onTestFinished(() => history.replaceState(runnerState, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath(ADDRESS)));
  const shell = await openBrainShell();
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(input instanceof Request ? input.url : String(input), location.href)
      .pathname;
    return pathname.endsWith(`/comments/${threadIdFor('thread-after-brain-rename')}`)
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
  shell.notifications.items.push(mention('after-brain-rename'));

  await renameBrain(shell.settings);

  const commentAddress = `/acme/roadmap/?thread=${threadIdFor('thread-after-brain-rename')}`;
  await page.getByTestId('notification-bell').click();
  const commentLink = await screen.findByRole('link', { name: /Alex mentioned you in Q3 plan/i });
  expect.soft(commentLink.getAttribute('href')).toBe(commentAddress);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByTestId('inbox-popover')).not.toBeInTheDocument();

  await shell.poll();
  const navigations = recordDocumentNavigations();
  const pushed: string[] = [];
  const pushState = history.pushState;
  history.pushState = function (state, unused, url) {
    pushed.push(String(url));
    pushState.call(this, state, unused, url);
  };
  onTestFinished(() => {
    history.pushState = pushState;
  });
  await page
    .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
    .getByRole('button', { name: 'Open', exact: true })
    .click();

  await expect.poll(() => pushed).toContain(commentAddress);
  expect(shell.router.state.location.pathname).toBe(ADDRESS);
  expect(navigations.urls()).toEqual([]);
});

test.each(['brain', 'workspace'] as const)(
  'the command palette still offers the other brains after the %s is renamed',
  async (renamed) => {
    const { settings, router } = await openBrainShell();
    if (renamed === 'brain') await renameBrain(settings);
    else await renameWorkspace(settings);

    await page.getByRole('banner').getByRole('button', { name: SEARCH_NAME }).click();
    const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await expect.element(palette).toBeVisible();
    await expect
      .element(palette.getByRole('option', { name: `Team ${LAUNCH.name}`, exact: true }))
      .toBeVisible();
    const current = renamed === 'brain' ? RENAMED_BRAIN.name : ROADMAP.name;
    await expect
      .element(palette.getByRole('option', { name: `Team ${current}`, exact: true }))
      .not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe(ADDRESS);
  },
);
