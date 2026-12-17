import { renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { isSkillsListCurrent, useSkills } from '@/hooks/use-skills';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake, SettingsApiOperation } from '@/lib/data/settings-api.test-helper';
import { systemChannelState } from '@/lib/system-channel-liveness';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import { ACME, GLOBEX, HANDBOOK_ID, handbook } from './settings-search.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const ACCESS_READS = new Set<SettingsApiOperation>(['brains.get', 'workspaces.list']);

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  switchBrainScope({ brainPath: null });
});

function answerBrainSearch(url: URL): Promise<Response> | undefined {
  if (!url.pathname.endsWith(`/v1/brains/${HANDBOOK_ID}/search`)) return undefined;
  return Promise.resolve(Response.json({ items: [] }));
}

async function accessRead(fake: SettingsApiFake) {
  await expect
    .poll(() => [...ACCESS_READS].every((read) => fake.requests.some((r) => r.operation === read)))
    .toBe(true);
  await expect.poll(() => queryClient.isFetching()).toBe(0);
}

function startupSkillsSnapshot() {
  const { result, unmount } = renderHook(() => useSkills({ enabled: false }));
  const { status, generation } = result.current;
  unmount();
  return { channel: systemChannelState(), status, current: isSkillsListCurrent(generation) };
}

async function openPaletteInBrain(
  role: 'owner' | 'editor',
  prepare?: (fake: SettingsApiFake) => void,
  waitForEntry?: () => Promise<void>,
) {
  const shell = renderCloudWebAt(
    '/acme/handbook/',
    { workspaces: [ACME, GLOBEX], brains: [handbook(role)] },
    answerBrainSearch,
    prepare,
  );
  const { fake } = shell;
  await shell.shownAt('/acme/handbook/');
  const search = page.getByRole('banner').getByRole('button', { name: SEARCH_NAME });
  await expect.element(search).toBeEnabled();
  await waitForEntry?.();
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  const before = fake.requests.length;
  await search.click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(palette).toBeVisible();
  const requestsSinceOpen = () => fake.requests.slice(before);
  return { shell, fake, palette, requestsSinceOpen };
}

function scrollPane(element: Element): Element {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight)
      return node;
  }
  return document.documentElement;
}

function inPane(element: Element): boolean {
  const box = element.getBoundingClientRect();
  const pane = scrollPane(element).getBoundingClientRect();
  return box.top >= pane.top && box.bottom <= Math.min(pane.bottom, window.innerHeight);
}

test('typing a setting in the palette lists it with its level and page, and choosing it opens that page with the setting in view', async () => {
  await page.viewport(1280, 480);
  const { shell, palette } = await openPaletteInBrain('owner');
  const input = palette.getByRole('combobox');

  await input.fill('transfer');
  await expect
    .element(
      palette.getByRole('option', { name: /Transfer to another workspace.*Brain › General/ }),
    )
    .toBeVisible();
  await input.fill('delete brain');

  const result = palette.getByRole('option', { name: /Delete brain.*Brain › General/ });
  await expect.element(result).toBeVisible();
  await result.click();

  await shell.shownAt('/acme/handbook/');
  await expect.poll(() => shell.router.state.location.search).toEqual({ settings: 'general' });
  await expect.element(palette).not.toBeInTheDocument();
  const setting = await screen.findByRole('button', { name: 'Delete brain' });
  await expect.poll(() => inPane(setting)).toBe(true);
});

test('the palette offers no setting a brain page would not show the person', async () => {
  const { fake, palette } = await openPaletteInBrain('editor');
  const input = palette.getByRole('combobox');

  await input.fill('delete');
  const deletedItems = palette.getByRole('option', { name: /Deleted items.*Brain › Trash/ });
  await expect.element(deletedItems).toBeVisible();
  await accessRead(fake);

  await input.fill('delete brain');
  await expect.element(deletedItems).not.toBeInTheDocument();
  expect(palette.getByRole('option', { name: /Delete brain/ }).query()).toBeNull();

  await input.fill('workspace');
  await expect.element(palette.getByRole('option', { name: /Workspace capacity/ })).toBeVisible();
  expect(palette.getByRole('option', { name: /Transfer to another workspace/ }).query()).toBeNull();
});

test('typing in the palette reads the access the pages are gated on, once, and no settings page', async () => {
  vi.stubGlobal('WebSocket', brainDocumentSocket('Handbook'));
  const workspaceListAfterVisit = Promise.withResolvers<SettingsApiFake['requests'][number]>();
  const { fake, palette, requestsSinceOpen } = await openPaletteInBrain(
    'owner',
    (fake) => {
      const workspaceList = {
        only: ({ params }: SettingsApiFake['requests'][number]) =>
          params.workspaceId === ACME.workspaceId,
      };
      const initialWorkspaceList = fake.hold('brains.list', workspaceList);
      const visitRefresh = fake.hold('brains.list', workspaceList);
      initialWorkspaceList.release();
      visitRefresh.release();
      workspaceListAfterVisit.resolve(visitRefresh.reached);
    },
    async () => {
      await workspaceListAfterVisit.promise;
      await expect.poll(startupSkillsSnapshot).toEqual({
        channel: 'live',
        status: 'ready',
        current: true,
      });
    },
  );
  const input = palette.getByRole('combobox');
  const result = palette.getByRole('option', { name: /Delete brain.*Brain › General/ });
  const settingsReads = () =>
    requestsSinceOpen()
      .filter((request) => request.operation !== 'brains.files.list')
      .map((request) => request.operation);

  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(settingsReads()).toEqual([]);
  await input.fill('delete brain');
  await expect.element(result).toBeVisible();
  await accessRead(fake);
  await input.fill('');
  await expect.element(result).not.toBeInTheDocument();
  await input.fill('theme');
  await expect.element(palette.getByRole('option', { name: /Theme.*You ›/ })).toBeVisible();
  await expect.poll(() => queryClient.isFetching()).toBe(0);

  const reads = settingsReads();
  expect(reads).toContain('brains.get');
  expect(reads.filter((operation) => !ACCESS_READS.has(operation))).toEqual([]);
  expect(new Set(reads).size).toBe(reads.length);
});
