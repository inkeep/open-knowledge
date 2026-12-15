import { focusManager, notifyManager } from '@tanstack/react-query';
import { act } from '@testing-library/react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { deepActiveElement } from '@/lib/focus-return';
import {
  discardPendingBrain,
  markPendingBrainFailed,
  notePendingWriting,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { shellQueries } from './shell-data';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});
afterEach(cleanupCloudWeb);

const workspace = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const handbook = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: workspace.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'editor' as const,
};
const surfaces = ['Home', 'Sidebar'] as const;
type Surface = (typeof surfaces)[number];
const home = page.getByRole('main');
const sidebar = page.getByRole('navigation', { name: 'Workspace' });
const welcome = home.getByRole('heading', {
  name: 'Welcome to OpenKnowledge',
  level: 1,
  exact: true,
});
const switcher = page.getByRole('button', { name: 'Workspace: Acme. Switch workspace' });

function panel(surface: Surface) {
  return surface === 'Home' ? home : sidebar;
}

function label(surface: Surface) {
  if (surface === 'Home') return home.getByRole('heading', { name: 'Jump back in', exact: true });
  const groupLabel = sidebar
    .getByText('Brains', { exact: true })
    .element()
    .closest('[data-slot="sidebar-group-label"]');
  assert.isNotNull(groupLabel);
  return page.elementLocator(groupLabel);
}

function expectFocusIn(surface: Element, phase: string) {
  const focused = deepActiveElement();
  expect.soft(surface.contains(document.activeElement), `${phase}: ${focused?.tagName}`).toBe(true);
  expect.soft(focused, phase).toBeVisible();
  if (!focused?.innerText.trim()) expect.soft(focused, phase).toHaveAccessibleName(/\S/);
}

function showListError(brains: readonly SettingsApiBrainSeed[]) {
  let restoreList: (() => void) | undefined;
  const { fake } = renderCloudWebAt(
    '/acme',
    { workspaces: [workspace], brains },
    undefined,
    (api) => {
      restoreList = api.failEvery('brains.list', { status: 503 });
    },
  );
  assert.isDefined(restoreList);
  return { fake, restoreList };
}

async function focusRetry(surface: Surface) {
  const retry = panel(surface).getByRole('button', { name: 'Try again' });
  await expect.element(retry).toBeEnabled();
  const button = retry.element();
  button.focus();
  await expect.element(retry).toHaveFocus();
  return button;
}

const brainsKey = () =>
  shellQueries(SETTINGS_API_ACCOUNT.userId).brains(workspace.workspaceId).queryKey;
const flushNotifications = () => new Promise<void>((resolve) => notifyManager.schedule(resolve));

async function holdListRead(fake: SettingsApiFake, trigger: () => void | Promise<void>) {
  const read = fake.hold('brains.list', { phase: 'request' });
  onTestFinished(read.release);
  await trigger();
  await read.reached;
  await act(flushNotifications);
  const query = queryClient.getQueryCache().find({ queryKey: brainsKey(), exact: true });
  assert.isDefined(query);
  const answer = query.promise;
  assert.isDefined(answer);
  expect(query.state.fetchStatus).toBe('fetching');
  return async () => {
    await act(async () => {
      read.release();
      await Promise.allSettled([answer]);
      await flushNotifications();
    });
    expect(query.state.fetchStatus).toBe('idle');
  };
}

const enter = () => userEvent.keyboard('{Enter}');

function blurIntoInactiveWindow(target: Element) {
  expect(document.activeElement).toBe(target);
  expect(document.visibilityState).toBe('visible');
  const inactive = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  onTestFinished(() => inactive.mockRestore());
  target.dispatchEvent(new FocusEvent('blur'));
  target.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  window.dispatchEvent(new FocusEvent('blur'));
}

test.for([
  { surface: 'Home', result: 'recovery' },
  { surface: 'Home', result: 'another failure' },
  { surface: 'Sidebar', result: 'recovery' },
  { surface: 'Sidebar', result: 'another failure' },
] as const)(
  '$surface keeps keyboard focus during a brain list retry and after $result',
  async ({ surface, result }) => {
    const { fake, restoreList } = showListError([handbook]);
    await focusRetry(surface);
    const settle = await holdListRead(fake, enter);
    expectFocusIn(panel(surface).element(), 'focus while the retry request is held');
    if (result === 'recovery') restoreList();
    await settle();
    if (result === 'recovery') {
      const role = surface === 'Home' ? 'link' : 'treeitem';
      await expect
        .element(panel(surface).getByRole(role, { name: handbook.name, exact: true }))
        .toBeVisible();
    } else {
      await expect.element(panel(surface).getByRole('button', { name: 'Try again' })).toBeEnabled();
      await expect
        .element(panel(surface).getByRole('alert'))
        .toHaveTextContent("Brains couldn't be loaded.");
    }
    expectFocusIn(panel(surface).element(), 'focus after the list settles');
    if (result === 'recovery') {
      const destination = label(surface);
      await expect.element(destination).toHaveFocus();
      await userEvent.tab();
      const next =
        surface === 'Home'
          ? home.getByRole('link', { name: handbook.name, exact: true })
          : sidebar.getByRole('button', { name: 'Find a brain' });
      await expect.element(next).toHaveFocus();
      await destination.click();
      expect(destination.element()).not.toHaveFocus();
    }
  },
);

test.for([
  { surface: 'Home', moveAway: false, outcome: 'the empty Home' },
  { surface: 'Sidebar', moveAway: false, outcome: 'the expanded sidebar' },
  { surface: 'Home', moveAway: true, outcome: 'the control chosen while waiting' },
] as const)(
  'an empty result from a $surface retry leaves focus on $outcome',
  async ({ surface, moveAway }) => {
    const { fake, restoreList } = showListError([]);
    await focusRetry(surface);
    const settle = await holdListRead(fake, enter);
    if (moveAway) {
      await expect.element(switcher).toBeEnabled();
      switcher.element().focus();
      await expect.element(switcher).toHaveFocus();
    }
    restoreList();
    await settle();
    await expect.element(welcome).toBeVisible();
    await expect.element(sidebar.getByText('No brains yet.')).toBeVisible();
    if (moveAway) expect(deepActiveElement()).toBe(switcher.element());
    else expect((surface === 'Home' ? welcome : label('Sidebar')).element()).toHaveFocus();
  },
);

async function retryPreviouslyLoadedEmptyList(surface: Surface) {
  const { fake } = renderCloudWebAt('/acme', { workspaces: [workspace], brains: [] });
  await expect.element(welcome).toBeVisible();
  await expect.element(sidebar.getByText('No brains yet.')).toBeVisible();
  const restoreList = fake.failEvery('brains.list', { status: 503 });
  await act(() => queryClient.invalidateQueries({ queryKey: brainsKey(), exact: true }));
  const button = await focusRetry(surface);
  const settle = await holdListRead(fake, enter);
  expect.soft(deepActiveElement(), 'focused retry with previously answered data').toBe(button);
  return { button, restoreList, settle };
}

test.for(surfaces)(
  '%s keeps the focused retry while rereading a previously loaded empty list',
  async (surface) => {
    const { button, settle } = await retryPreviouslyLoadedEmptyList(surface);
    await settle();
    await expect.element(panel(surface).getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(deepActiveElement()).toBe(button);
  },
);

test.for(surfaces)(
  '%s hands off the focused retry when a previously loaded empty list recovers',
  async (surface) => {
    const { restoreList, settle } = await retryPreviouslyLoadedEmptyList(surface);
    restoreList();
    await settle();
    await expect.element(welcome).toBeVisible();
    await expect.element(sidebar.getByText('No brains yet.')).toBeVisible();
    expect((surface === 'Home' ? welcome : label('Sidebar')).element()).toHaveFocus();
  },
);

test.for(surfaces)(
  '%s keeps its retry destination on blur without an in-page focus move',
  async (surface) => {
    const { fake, restoreList } = showListError([]);
    await focusRetry(surface);
    const settle = await holdListRead(fake, enter);
    const destination = label(surface);
    await expect.element(destination).toHaveFocus();
    blurIntoInactiveWindow(destination.element());
    expect.soft(destination.element(), 'focus while the list remains pending').toHaveFocus();
    restoreList();
    await settle();
    await expect.element(welcome).toBeVisible();
    expect(document.hasFocus()).toBe(false);
    expect((surface === 'Home' ? welcome : destination).element()).toHaveFocus();
  },
);

test('the welcome heading keeps its keyboard focus indicator on blur without an in-page focus move', async ({
  signal,
}) => {
  const stylesheet = await commands.buildAppStylesheet();
  signal.throwIfAborted();
  const style = document.createElement('style');
  style.textContent = stylesheet;
  document.head.append(style);
  onTestFinished(() => style.remove());
  const { fake, restoreList } = showListError([]);
  await focusRetry('Home');
  const settle = await holdListRead(fake, enter);
  restoreList();
  await settle();
  await expect.element(welcome).toHaveFocus();
  const heading = welcome.element();
  expect(heading.matches(':focus-visible')).toBe(true);
  expect(getComputedStyle(heading).outlineStyle).not.toBe('none');
  blurIntoInactiveWindow(heading);
  expect(heading).toHaveFocus();
  expect(getComputedStyle(heading).outlineStyle).not.toBe('none');
});

test('Home hands focus to welcome when the last failed creation disappears after retry', async () => {
  const { fake, restoreList } = showListError([]);
  await focusRetry('Home');
  const settle = await holdListRead(fake, enter);
  const accountId = SETTINGS_API_ACCOUNT.userId;
  const brainId = crypto.randomUUID();
  act(() => {
    recordAcceptedBrain(accountId, {
      workspaceId: workspace.workspaceId,
      workspaceAlias: workspace.alias,
      brainId,
      alias: 'notes',
      name: 'Notes',
      description: '',
      createdAt: Date.now(),
      audience: 'team',
    });
    notePendingWriting(accountId, brainId);
    markPendingBrainFailed(accountId, brainId, 'setup-failed');
  });
  restoreList();
  await settle();
  await expect.element(home.getByRole('link', { name: 'Review the writing' })).toBeVisible();
  await expect.element(label('Home')).toHaveFocus();
  act(() => discardPendingBrain(accountId, brainId));
  await expect.element(welcome).toBeVisible();
  expect(welcome.element()).toHaveFocus();
});

async function automaticRefetch(surface: Surface, keepSwitcher: boolean) {
  const { fake, restoreList } = showListError([handbook]);
  await focusRetry(surface);
  if (keepSwitcher) {
    await expect.element(switcher).toBeEnabled();
    switcher.element().focus();
    await expect.element(switcher).toHaveFocus();
  }
  function expectOwner(phase: string) {
    if (keepSwitcher) expect.soft(switcher.element(), phase).toHaveFocus();
    else expectFocusIn(panel(surface).element(), phase);
  }
  const settle = await holdListRead(fake, () => focusManager.onFocus());
  expectOwner('focus during automatic refetch');
  restoreList();
  await settle();
  const role = surface === 'Home' ? 'link' : 'treeitem';
  await expect
    .element(panel(surface).getByRole(role, { name: handbook.name, exact: true }))
    .toBeVisible();
  expectOwner('focus after automatic refetch');
}

test.for(surfaces)(
  '%s keeps the focused list position during automatic refetch',
  async (surface) => {
    await automaticRefetch(surface, false);
  },
);

test('an automatic refetch respects focus on the workspace switcher', async () => {
  await automaticRefetch('Home', true);
});

test('the sidebar keeps focus on recovery after the empty Home lost its focused action', async () => {
  let listHandbook: (() => void) | undefined;
  const { fake } = renderCloudWebAt(
    '/acme',
    { workspaces: [workspace], brains: [handbook] },
    undefined,
    (api) => {
      const brain = api.brains.get(handbook.brainId);
      assert.isDefined(brain);
      api.brains.delete(handbook.brainId);
      listHandbook = () => api.brains.set(handbook.brainId, brain);
    },
  );
  assert.isDefined(listHandbook);
  await expect.element(welcome).toBeVisible();
  const create = home.getByRole('button', { name: /^New brain/ });
  await expect.element(create).toBeEnabled();
  const emptyAction = create.element();
  emptyAction.focus();
  expect(emptyAction).toHaveFocus();

  const restoreList = fake.failEvery('brains.list', { status: 503 });
  await act(() => queryClient.invalidateQueries({ queryKey: brainsKey(), exact: true }));
  await expect.element(home.getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(emptyAction.isConnected).toBe(false);
  const retry = await focusRetry('Sidebar');
  const settle = await holdListRead(fake, enter);
  expect(retry).toHaveFocus();

  listHandbook();
  restoreList();
  await settle();
  await expect.element(home.getByRole('link', { name: handbook.name, exact: true })).toBeVisible();
  await expect
    .element(sidebar.getByRole('treeitem', { name: handbook.name, exact: true }))
    .toBeVisible();
  expectFocusIn(sidebar.element(), 'focus after the sidebar retry replaces the empty list');
});
