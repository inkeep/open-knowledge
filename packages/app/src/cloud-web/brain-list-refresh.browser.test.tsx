import { focusManager } from '@tanstack/react-query';
import { act } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { SettingsApiBrainSeed, SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { sidebarBrainNames, sidebarBrainRow } from './shell-brain-tree.test-helper';
import { SETTING_UP_POLL_MS } from './workspace-home-state';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const HANDBOOK: SettingsApiBrainSeed = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const ROADMAP: SettingsApiBrainSeed = {
  brainId: 'b000001f-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};

routeQueryFocusToReturns(focusManager);

afterEach(cleanupCloudWeb);

function brainListReads(fake: SettingsApiFake): number {
  return fake.requests.filter((request) => request.operation === 'brains.list').length;
}

function setStatus(fake: SettingsApiFake, brainId: string, status: 'pending' | 'ready') {
  const seeded = fake.brains.get(brainId);
  if (seeded === undefined) throw new Error(`${brainId} was not seeded`);
  fake.brains.set(brainId, { ...seeded, brain: { ...seeded.brain, status } });
}

function listElsewhere(fake: SettingsApiFake, seed: SettingsApiBrainSeed) {
  const [template] = fake.brains.values();
  if (template === undefined) throw new Error('seed one brain for the new brain to copy');
  fake.brains.set(seed.brainId, {
    ...template,
    brain: {
      ...template.brain,
      id: seed.brainId,
      name: seed.name,
      alias: seed.alias,
      status: 'ready',
    },
  });
}

const LOADING_STATE =
  '[data-slot="shell-list-status"], [data-slot="shell-sidebar"] [data-slot="sidebar-menu-skeleton"], [aria-busy="true"]';
const SETTING_UP_LABEL = 'Setting up';

interface BrainListSurface {
  readonly name: string;
  readonly path: string;
  readonly root: () => Element;
  readonly listed: (brain: string) => boolean;
  readonly opens: (brain: string) => boolean;
  readonly showsSettingUp: (brain: string) => boolean;
}

function shellSidebar(): Element {
  const sidebar = document.querySelector('[data-slot="shell-sidebar"]');
  if (sidebar === null) throw new Error('no sidebar');
  return sidebar;
}

const SIDEBAR: BrainListSurface = {
  name: 'the sidebar',
  path: '/acme/~/nope',
  root: shellSidebar,
  listed: (brain) => sidebarBrainNames().includes(brain),
  opens: (brain) => sidebarBrainRow(brain).getAttribute('aria-disabled') !== 'true',
  showsSettingUp: (brain) =>
    sidebarBrainRow(brain).getAttribute('aria-description') === SETTING_UP_LABEL,
};

function showsLoading(surface: BrainListSurface): boolean {
  return surface.root().querySelector(LOADING_STATE) !== null;
}

function flushQueryNotifications() {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

const held: ReturnType<SettingsApiFake['hold']>[] = [];

async function showBrains(surface: BrainListSurface, brains: readonly SettingsApiBrainSeed[]) {
  const shell = renderCloudWebAt(surface.path, { workspaces: [ACME], brains }, undefined, (fake) =>
    held.push(fake.hold('brains.list')),
  );
  const [firstRead] = held.splice(0);
  if (firstRead === undefined) throw new Error('the first brain list read was not held');
  await shell.shownAt(surface.path);
  await firstRead.reached;
  await vi.waitFor(() => expect(showsLoading(surface)).toBe(true));
  firstRead.release();
  await vi.waitFor(() => expect(surface.listed(HANDBOOK.name)).toBe(true));
  expect(showsLoading(surface)).toBe(false);
  return shell;
}

async function expectQuietRefresh(
  surface: BrainListSurface,
  fake: SettingsApiFake,
  trigger: () => Promise<unknown>,
) {
  const refresh = fake.hold('brains.list');
  await trigger();
  await refresh.reached;
  await flushQueryNotifications();
  expect(surface.listed(HANDBOOK.name)).toBe(true);
  expect(showsLoading(surface)).toBe(false);
  refresh.release();
}

const RETURNS = [
  { name: 'the window regains focus', send: () => window.dispatchEvent(new Event('focus')) },
  {
    name: 'the tab becomes visible',
    send: () => document.dispatchEvent(new Event('visibilitychange')),
  },
] as const;

describe.each([SIDEBAR])('$name', (surface) => {
  test.each(RETURNS)(
    'shows a brain made on another device once $name, with no loading state while it refreshes',
    async ({ send }) => {
      const { fake } = await showBrains(surface, [HANDBOOK]);

      listElsewhere(fake, ROADMAP);
      await expectQuietRefresh(surface, fake, async () =>
        act(() => {
          window.dispatchEvent(new Event('blur'));
          send();
        }),
      );

      await vi.waitFor(() => expect(surface.opens(ROADMAP.name)).toBe(true));
    },
  );

  test('turns a brain setting up ready without navigating, with no loading state while it polls, then stops polling', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => vi.useRealTimers());
    const { fake, router } = await showBrains(surface, [
      HANDBOOK,
      { ...ROADMAP, status: 'pending' },
    ]);
    await vi.waitFor(() => expect(surface.showsSettingUp(ROADMAP.name)).toBe(true));

    setStatus(fake, ROADMAP.brainId, 'ready');
    await expectQuietRefresh(surface, fake, () =>
      act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS)),
    );

    await vi.waitFor(() => expect(surface.showsSettingUp(ROADMAP.name)).toBe(false));
    expect(router.state.location.pathname).toBe(surface.path);
    const readsOnceReady = brainListReads(fake);
    await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS * 10));
    expect(brainListReads(fake)).toBe(readsOnceReady);
  });
});
