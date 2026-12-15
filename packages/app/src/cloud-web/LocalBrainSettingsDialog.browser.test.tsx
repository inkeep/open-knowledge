import {
  brainIdOnWire,
  type DeviceBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import { use } from 'react';
import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { FilesToolbarActionContext } from '@/components/files-toolbar-action';
import { Button } from '@/components/ui/base-button';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { __resetContentTrashForTests, setContentTrashRetentionDays } from '@/lib/content-trash';
import type { SettingsApiTrashEntry } from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { useOpenBrainSettings } from '@/settings/open-brain-settings';
import { redirectOldLocalBrainSettingsAddress } from './brain-settings-navigation';
import { shownAddress } from './brain-settings-routes.test-helper';
import { LocalBrainSettingsDialog } from './LocalBrainSettingsDialog';
import { LocalBrainSettingsOpener } from './LocalBrainSettingsOpener';
import { localBrainPath } from './this-computer-paths';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

function deviceBrainId(value: string): DeviceBrainId {
  const parsed = parseDeviceBrainId(value);
  if (parsed === undefined) throw new Error(`not a brain id: ${value}`);
  return parsed;
}

const BRAIN_ID = deviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
const BRAIN = { host: 'device', brainId: BRAIN_ID } as const;
const BRAIN_PATH = `${localBrainPath(BRAIN_ID)}/`;
const OLD_SETTINGS_PATH = `${localBrainPath(BRAIN_ID)}/~/settings`;
const settingsAt = (section: string) => `${BRAIN_PATH}?settings=${section}`;
const DELETED_AT = Date.now() - 60_000;
const DELETED_PAGE: SettingsApiTrashEntry = {
  id: 'trash-meeting-notes',
  kind: 'document',
  path: 'notes/meeting-notes',
  deletedAt: new Date(DELETED_AT).toISOString(),
  createdAt: new Date(DELETED_AT).toISOString(),
  expiresAt: new Date(DELETED_AT + 7 * 24 * 60 * 60_000).toISOString(),
  bytes: 1024,
  fileCount: 1,
};

function BrainContent() {
  const openBrainSettings = useOpenBrainSettings();
  const toolbarAction = use(FilesToolbarActionContext);
  return (
    <>
      <h1>Notebook page</h1>
      <Button onClick={() => openBrainSettings('trash')}>Open the trash</Button>
      {toolbarAction}
    </>
  );
}

function brainFactsArrive({ keepsTrash }: { keepsTrash: boolean }) {
  act(() => {
    setContentTrashRetentionDays(keepsTrash ? 30 : undefined);
    setAdvertisedServerCapabilities({});
  });
}

async function mountLocalBrainAt(
  path: string,
  {
    keepsTrash,
    facts = 'before-arrival',
  }: { keepsTrash: boolean; facts?: 'before-arrival' | 'later' },
) {
  onTestFinished(() => {
    __resetContentTrashForTests();
    __resetServerCapabilitiesStoreForTests();
  });
  const root = createRootRoute();
  const brain = createRoute({
    getParentRoute: () => root,
    path: '/this-device/$brainId',
    validateSearch: brainSettingsSearch,
    component: () => (
      <LocalBrainSettingsOpener>
        <Outlet />
        <LocalBrainSettingsDialog brainId={BRAIN_ID} />
      </LocalBrainSettingsOpener>
    ),
  });
  const content = createRoute({ getParentRoute: () => brain, path: '/', component: BrainContent });
  const settings = createRoute({
    getParentRoute: () => brain,
    path: '/~/settings/$',
    beforeLoad: ({ params, preload }) => {
      if (!preload) redirectOldLocalBrainSettingsAddress(params);
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([brain.addChildren([content, settings])]),
    history: createMemoryHistory({ initialEntries: [`${localBrainPath(BRAIN_ID)}/`] }),
    trailingSlash: 'preserve',
  });
  const harness = mountSettingsSection(() => <RouterProvider router={router} />, {
    brainPath: localBrainPath(BRAIN_ID),
    localBrain: {
      kind: 'local',
      id: BRAIN_ID,
      name: 'Notebook',
      description: '',
      folder: '/brains/notes',
    },
    brainSettings: { [brainIdOnWire(BRAIN)]: { stored: { 'validation.links': 'off' } } },
    trash: { [brainIdOnWire(BRAIN)]: { entries: [DELETED_PAGE], retentionDays: 30 } },
  });
  if (facts === 'before-arrival') brainFactsArrive({ keepsTrash });
  await act(() => router.navigate({ href: path }));
  return { router, harness };
}

function dialogNamed(name: string) {
  return screen.findByRole('dialog', { name });
}

function sectionLinks() {
  return within(screen.getByRole('navigation', { name: 'Brain settings' }));
}

describe("a local brain's settings, opened by address", () => {
  test('the old Skills Studio settings address opens Files and links over the brain', async () => {
    const { router } = await mountLocalBrainAt(`${OLD_SETTINGS_PATH}/skills`, {
      keepsTrash: true,
    });

    expect(await dialogNamed('Files and links')).toBeVisible();
    await waitFor(() => expect(shownAddress(router)).toBe(settingsAt('preferences')));
    expect(screen.getByText('Notebook page')).toBeInTheDocument();
  });

  test('the old General settings address opens General over the brain', async () => {
    const { router } = await mountLocalBrainAt(`${OLD_SETTINGS_PATH}/general`, {
      keepsTrash: true,
    });

    expect(await dialogNamed('General')).toBeVisible();
    await waitFor(() => expect(shownAddress(router)).toBe(settingsAt('general')));
  });

  test('the General address shows Brain details under the General heading', async () => {
    const { router } = await mountLocalBrainAt(settingsAt('general'), { keepsTrash: true });
    expect(await dialogNamed('General')).toBeVisible();
    expect(shownAddress(router)).toBe(settingsAt('general'));
    const group = await screen.findByRole('region', { name: 'Brain details' });
    expect(within(group).getByText('Notebook')).toBeVisible();
    expect(sectionLinks().getByRole('link', { name: 'General' })).toHaveAttribute(
      'href',
      settingsAt('general'),
    );
  });

  test('closing settings opened by address leaves the brain at its own address, with no settings in it', async () => {
    const { router, harness } = await mountLocalBrainAt(settingsAt('trash'), { keepsTrash: true });
    const dialog = await dialogNamed('Trash');

    await harness.user.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() => expect(shownAddress(router)).toBe(BRAIN_PATH));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { level: 1, name: 'Notebook page' })).toBeVisible();
  });

  test('a failed rename after leaving General offers a way back to the name', async () => {
    const { router, harness } = await mountLocalBrainAt(settingsAt('general'), {
      keepsTrash: true,
    });
    const pencil = await screen.findByRole('button', { name: 'Edit name' });
    pencil.focus();
    await harness.user.keyboard('{Enter}');
    const field = page
      .getByRole('dialog', { name: 'Edit name' })
      .getByRole('textbox', { name: 'Name' });
    await expect.element(field).toHaveFocus();
    await field.fill('Field guide');
    harness.fake.failNext('brains.update', { status: 503 });
    const held = harness.fake.hold('brains.update');
    onTestFinished(held.release);
    await harness.user.keyboard('{Enter}');
    await held.reached;
    await act(() => router.navigate({ href: settingsAt('preferences') }));
    await dialogNamed('Files and links');
    held.release();
    const notice = page
      .getByRole('dialog', { name: 'Not saved' })
      .filter({ hasText: 'Name in this brain' });
    await expect.element(notice.getByText('Not saved', { exact: true })).toBeVisible();
    const open = notice.getByRole('button', { name: 'Open' });
    await expect.element(open).toBeEnabled();
    open.element().focus();
    await harness.user.keyboard('{Enter}');
    await waitFor(() => expect(shownAddress(router)).toBe(settingsAt('general')));
    expect(await screen.findByRole('button', { name: 'Edit name' })).toBeVisible();
  });
  test('a rename cut off by entering the brain again closes the dialog with no notice and no further read', async () => {
    const { harness } = await mountLocalBrainAt(settingsAt('general'), {
      keepsTrash: true,
    });
    const group = page.getByRole('region', { name: 'Brain details' });
    await expect.element(group.getByText('Notebook')).toBeVisible();
    const pencil = await screen.findByRole('button', { name: 'Edit name' });
    pencil.focus();
    await harness.user.keyboard('{Enter}');
    const dialog = page.getByRole('dialog', { name: 'Edit name' });
    const field = dialog.getByRole('textbox', { name: 'Name' });
    await expect.element(field).toHaveFocus();
    await field.fill('Field guide');
    const held = harness.fake.hold('brains.update', { phase: 'request' });
    onTestFinished(held.release);
    await harness.user.keyboard('{Enter}');
    await held.reached;
    const brainReads = () =>
      harness.fake.requests.filter(({ operation }) => operation === 'brains.get').length;
    const readsBeforeCut = brainReads();
    act(() => switchBrainScope(getBrainScope()));
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(group.getByText('Notebook')).toBeVisible();
    expect(page.getByRole('dialog').filter({ hasText: 'Name in this brain' }).elements()).toEqual(
      [],
    );
    expect(brainReads()).toBe(readsBeforeCut);
  });

  test('Files and links shows what the brain stores, under its own heading', async () => {
    await mountLocalBrainAt(settingsAt('preferences'), { keepsTrash: true });

    expect(await dialogNamed('Files and links')).toBeTruthy();
    const brokenLinks = await screen.findByRole('combobox', { name: 'Broken internal links' });
    await waitFor(() =>
      expect(brokenLinks.querySelector('[data-slot="select-value"]')?.textContent).toBe(
        "Don't show",
      ),
    );
  });

  test('Trash lists what the brain deleted, for a brain that keeps deleted files', async () => {
    await mountLocalBrainAt(settingsAt('trash'), { keepsTrash: true });

    expect(await dialogNamed('Trash')).toBeTruthy();
    const table = await screen.findByRole('table', { name: 'Trash' });
    await waitFor(() => expect(within(table).getByText('meeting-notes')).toBeTruthy());
  });

  test('Trash stays shown when the brain’s facts arrive after the page, as on a reload', async () => {
    const { router } = await mountLocalBrainAt(settingsAt('trash'), {
      keepsTrash: true,
      facts: 'later',
    });
    expect(await dialogNamed('Trash')).toBeTruthy();
    expect(shownAddress(router)).toBe(settingsAt('trash'));

    brainFactsArrive({ keepsTrash: true });

    const table = await screen.findByRole('table', { name: 'Trash' });
    await waitFor(() => expect(within(table).getByText('meeting-notes')).toBeTruthy());
    expect(screen.getByRole('dialog', { name: 'Trash' })).toBeTruthy();
    expect(shownAddress(router)).toBe(settingsAt('trash'));
  });

  test('Trash gives way to Files and links once the brain’s late facts say it keeps no deleted files', async () => {
    const { router } = await mountLocalBrainAt(settingsAt('trash'), {
      keepsTrash: false,
      facts: 'later',
    });
    expect(await dialogNamed('Trash')).toBeTruthy();

    brainFactsArrive({ keepsTrash: false });

    await waitFor(() => expect(shownAddress(router)).toBe(settingsAt('preferences')));
    expect(await dialogNamed('Files and links')).toBeTruthy();
  });

  test.each([
    ['trash, on a brain that keeps no deleted files', 'trash', false],
    ['a page that needs a workspace', 'people', true],
    ['no page at all', 'nothing-here', true],
  ])('an address for %s lands on Files and links', async (_case, section, keepsTrash) => {
    const { router } = await mountLocalBrainAt(settingsAt(section), { keepsTrash });

    await waitFor(() => expect(shownAddress(router)).toBe(settingsAt('preferences')));
    expect(await dialogNamed('Files and links')).toBeTruthy();
  });
});

describe("opening a local brain's settings from its content", () => {
  test('a section opened from the brain shows over its content, with focus in the dialog, and Escape returns focus to what opened it', async () => {
    const { router, harness } = await mountLocalBrainAt(BRAIN_PATH, { keepsTrash: true });
    const opener = await screen.findByRole('button', { name: 'Open the trash' });

    await harness.user.click(opener);

    const dialog = await dialogNamed('Trash');
    expect(shownAddress(router)).toBe(settingsAt('trash'));
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(screen.getByText('Notebook page')).toBeInTheDocument();

    await harness.user.keyboard('{Escape}');

    await waitFor(() => expect(shownAddress(router)).toBe(BRAIN_PATH));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  test('Back after opening settings closes them and leaves the brain where it was', async () => {
    const { router, harness } = await mountLocalBrainAt(BRAIN_PATH, { keepsTrash: true });
    await harness.user.click(await screen.findByRole('button', { name: 'Open the trash' }));
    await dialogNamed('Trash');

    act(() => router.history.back());

    await waitFor(() => expect(shownAddress(router)).toBe(BRAIN_PATH));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('the Files toolbar’s settings link opens Files and links, and closing it goes back to the brain', async () => {
    const { router, harness } = await mountLocalBrainAt(BRAIN_PATH, { keepsTrash: true });
    const link = await screen.findByRole('link', { name: 'Brain settings' });
    expect(link).toHaveAttribute('href', settingsAt('preferences'));

    await harness.user.click(link);

    const dialog = await dialogNamed('Files and links');
    expect(shownAddress(router)).toBe(settingsAt('preferences'));
    await harness.user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(shownAddress(router)).toBe(BRAIN_PATH));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe("a local brain's settings sections", () => {
  const listed = async () => {
    await screen.findByRole('dialog');
    return sectionLinks()
      .getAllByRole('link')
      .map((link) => link.textContent);
  };

  test('lists General, Files and links and Trash', async () => {
    await mountLocalBrainAt(settingsAt('preferences'), { keepsTrash: true });

    expect(await listed()).toEqual(['General', 'Files and links', 'Trash']);
  });

  test('leaves Trash out for a brain that keeps no deleted files', async () => {
    await mountLocalBrainAt(settingsAt('preferences'), { keepsTrash: false });

    expect(await listed()).toEqual(['General', 'Files and links']);
  });

  test('switching sections keeps one history entry, so Back closes settings', async () => {
    const { router, harness } = await mountLocalBrainAt(BRAIN_PATH, { keepsTrash: true });
    await harness.user.click(await screen.findByRole('link', { name: 'Brain settings' }));
    await dialogNamed('Files and links');

    await harness.user.click(sectionLinks().getByRole('link', { name: 'Trash' }));
    await dialogNamed('Trash');
    expect(shownAddress(router)).toBe(settingsAt('trash'));
    expect(sectionLinks().getByRole('link', { name: 'Trash' })).toHaveAttribute(
      'aria-current',
      'page',
    );

    act(() => router.history.back());
    await waitFor(() => expect(shownAddress(router)).toBe(BRAIN_PATH));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
