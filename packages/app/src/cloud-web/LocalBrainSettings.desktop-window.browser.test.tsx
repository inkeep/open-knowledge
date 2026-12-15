import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { holdShownLocalBrainServer } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window/desktop-window.test-helper';
import { desktopWindowRouter } from './desktop-window/window-router';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN = { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) } as const;

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test("a local brain's settings address in a main desktop window opens that section over the brain, with the brain's sections beside it", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: signedOutThisComputer,
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  await desktopWindowRouter().navigate({
    to: '/this-device/$brainId/',
    params: { brainId: BRAIN_ID },
    search: { settings: 'preferences' },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  const dialog = await screen.findByRole('dialog', { name: 'Files and links' });
  const sections = within(dialog).getByRole('navigation', { name: 'Brain settings' });
  expect(within(sections).getByRole('link', { name: 'Files and links' }).getAttribute('href')).toBe(
    `/this-device/${BRAIN_ID}/?settings=preferences`,
  );
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeVisible();
});

const OTHER_BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';
const LINKS = 'validation.links';

async function openFolderPreferences() {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const fake = installSettingsApi({
    brainSettings: {
      [BRAIN_ID]: { stored: { [LINKS]: 'off' } },
      [OTHER_BRAIN_ID]: { stored: { [LINKS]: 'on' } },
    },
  });
  onTestFinished(() => fake.uninstall());
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      const localFetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation((url, init) =>
        new URL(url).origin === BRAIN_SERVER && new URL(url).pathname.endsWith('/settings')
          ? fetch(url, init)
          : localFetch(url, init),
      );
    },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  const preferences = async (brainId: string) => {
    await desktop.router.navigate({
      to: '/this-device/$brainId/',
      params: { brainId },
      search: { settings: 'preferences' },
    });
    await desktop.shownAt(`/this-device/${brainId}/`);
    return screen.findByRole('combobox', { name: 'Broken internal links' });
  };
  const trigger = await preferences(BRAIN_ID);
  const writes = () =>
    fake.requests.filter(({ operation }) => operation === 'brains.settings.update');
  return { fake, trigger, preferences, writes };
}

test('a queued setting change stays with its originating folder brain', async () => {
  const { fake, trigger, preferences, writes } = await openFolderPreferences();
  const first = fake.hold('brains.settings.update');
  onTestFinished(first.release);
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: 'Show' }));
  await first.reached;
  await vi.waitFor(() => expect(fake.brainSettings.get(BRAIN_ID)?.stored[LINKS]).toBe('on'));
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: "Don't show" }));
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(2));

  await preferences(OTHER_BRAIN_ID);
  await vi.waitFor(() =>
    expect(
      fake.requests.some(
        ({ operation, url }) =>
          operation === 'brains.settings.get' &&
          new URL(url).pathname === `/v1/brains/${OTHER_BRAIN_ID}/settings`,
      ),
    ).toBe(true),
  );
  first.release();
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(writes().map(({ url }) => new URL(url).pathname)).toEqual([
    `/v1/brains/${BRAIN_ID}/settings`,
  ]);
  expect(fake.brainSettings.get(OTHER_BRAIN_ID)?.stored[LINKS]).toBe('on');
  expect(queryClient.getMutationCache().getAll().at(-1)?.state.error).toMatchObject({
    failure: { kind: 'superseded' },
  });
});

test('a setting changed while the shown folder brain reconnects is reported not saved', async () => {
  const { trigger, writes } = await openFolderPreferences();
  onTestFinished(holdShownLocalBrainServer());
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: 'Show' }));
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));

  expect(writes()).toHaveLength(0);
  expect(queryClient.getMutationCache().getAll().at(-1)?.state.error).toMatchObject({
    failure: { kind: 'failed' },
  });
  expect(await screen.findAllByText('Not saved')).not.toHaveLength(0);
});

test('a folder setting held until pagehide is sent once with keepalive', async () => {
  const { trigger, writes } = await openFolderPreferences();
  trigger.focus();
  await screen.findByRole('option', { name: 'Show', hidden: true });
  await userEvent.keyboard('s');
  await vi.waitFor(() => expect(trigger.textContent).toBe('Show'));
  expect(writes()).toHaveLength(0);

  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  await vi.waitFor(() => expect(writes()).toHaveLength(1));
  trigger.blur();
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(writes()).toMatchObject([
    {
      params: { brainId: BRAIN_ID },
      body: { set: { [LINKS]: 'on' } },
      keepalive: true,
    },
  ]);
});

test("a local brain's Folder sync page shows the brain's folder and reveals it in the file manager", async () => {
  const folder = '/Users/ada/Field notes';
  const showItemInFolder = vi.fn<OkDesktopBridge['shell']['showItemInFolder']>(async () => {});
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          {
            id: BRAIN_ID,
            name: 'Field notes',
            description: '',
            lastOpenedAt: null,
            createdAt: null,
            folder,
            availability: { kind: 'available' },
          },
        ],
        nextCursor: null,
      }));
    },
    members: { shell: { showItemInFolder } as unknown as OkDesktopBridge['shell'] },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  await desktopWindowRouter().navigate({
    to: '/this-device/$brainId/',
    params: { brainId: BRAIN_ID },
    search: { settings: 'folder-sync' },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  const dialog = await screen.findByRole('dialog', { name: 'Folder sync' });
  expect(within(dialog).getByRole('link', { name: 'Folder sync' }).getAttribute('href')).toBe(
    `/this-device/${BRAIN_ID}/?settings=folder-sync`,
  );
  expect((await screen.findByTestId('folder-sync-path')).getAttribute('title')).toBe(folder);
  expect(
    screen.getByText('This brain is kept as files in this folder on this device.'),
  ).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Reveal in Finder' }));
  expect(showItemInFolder.mock.calls).toEqual([[folder]]);
});

test('saving a local brain name reads this computer’s brain list again', async () => {
  const brain = { WebSocket: brainDocumentSocket('Notes') };
  serveBrainToThePage(brain);
  const fake = installSettingsApi({
    localBrain: {
      kind: 'local',
      id: BRAIN_ID,
      name: 'Journal',
      description: '',
      folder: '/brains/Field notes',
    },
  });
  onTestFinished(() => fake.uninstall());
  const list = vi.fn(() => ({ items: [], nextCursor: null }));
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', list);
      const localFetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation((url, init) =>
        url === `${BRAIN_SERVER}/v1/brains/${BRAIN_ID}` ? fetch(url, init) : localFetch(url, init),
      );
    },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  await desktop.router.navigate({
    to: '/this-device/$brainId/',
    params: { brainId: BRAIN_ID },
    search: { settings: 'general' },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  const edit = await screen.findByRole('button', { name: 'Edit name' });
  edit.focus();
  await userEvent.keyboard('{Enter}');
  const field = page
    .getByRole('dialog', { name: 'Edit name' })
    .getByRole('textbox', { name: 'Name' });
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue('Journal');
  await field.fill('Field guide');
  const before = list.mock.calls.length;
  expect(before).toBeGreaterThan(0);
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('region', { name: 'Brain details' }).getByText('Field guide'))
    .toBeVisible();
  await expect.poll(() => list.mock.calls.length).toBeGreaterThan(before);
  expect(
    fake.requests
      .filter(({ operation }) => operation === 'brains.update')
      .map(({ url, body }) => ({ url, body })),
  ).toEqual([{ url: `${BRAIN_SERVER}/v1/brains/${BRAIN_ID}`, body: { name: 'Field guide' } }]);
});
