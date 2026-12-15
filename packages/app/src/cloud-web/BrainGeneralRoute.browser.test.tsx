import type { CloudConvertReleaseResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { notifyManager, useQuery } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  BRAIN_ID as DESKTOP_BRAIN_ID,
  showCloudBrain,
} from '@/components/CloudFolderBadge.test-helper';
import { _resetAppliedWindowView } from '@/lib/applied-window-report';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import {
  cloudBrainIdentity,
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { brainSettingsRoutes, shownAddress } from './brain-settings-routes.test-helper';
import { shellQueries } from './shell-data';

const UNAVAILABLE = "This section couldn't be loaded.";
const ARCHIVE_BRAIN_ID = '5c2e9b7a-1d4f-4a8e-b3c6-7f0a2d9e1b4c';
const DOCS_BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

function BrainListRead() {
  const list = useQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).brains('ws_acme'));
  return (
    <>
      <output aria-label="Project list read">{list.status}</output>
      <ul aria-label="Listed brains">
        {list.data?.items.map((brain) => (
          <li key={brain.id}>{brain.name}</li>
        ))}
      </ul>
    </>
  );
}

function listedBrains(): string[] {
  const list = document.querySelector('ul[aria-label="Listed brains"]');
  if (list === null) throw new Error('the brain list read is not mounted');
  return [...list.querySelectorAll('li')].map((item) => item.textContent ?? '');
}

function openBrainInPage(brainId: string): void {
  setBrowserBrainId(brainId);
  onTestFinished(() => setBrowserBrainId(null));
}

function mountBrainSettings(
  initialPath = '/acme/docs/?settings=general',
  docsRole: 'editor' | 'owner' = 'editor',
  transfer: Pick<SettingsApiBrainSeed, 'audience' | 'people'> & {
    readonly workspaces?: readonly SettingsApiWorkspaceSeed[];
  } = {},
  docsBrainId = DOCS_BRAIN_ID,
) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    routeTree: root.addChildren([brainSettingsRoutes(root)]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    trailingSlash: 'preserve',
  });
  const h = mountSettingsSection(
    () => (
      <>
        <RouterProvider router={router} />
        <BrainListRead />
      </>
    ),
    {
      workspaces: [
        { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'owner' },
        ...(transfer.workspaces ?? []),
      ],
      brains: [
        {
          brainId: ARCHIVE_BRAIN_ID,
          workspaceId: 'ws_acme',
          name: 'Archive',
          alias: 'archive',
          role: 'editor',
        },
        {
          brainId: docsBrainId,
          workspaceId: 'ws_acme',
          name: 'Docs',
          alias: 'docs',
          role: docsRole,
          ...(transfer.audience === undefined ? {} : { audience: transfer.audience }),
          ...(transfer.people === undefined ? {} : { people: transfer.people }),
        },
      ],
      ...(docsBrainId === DESKTOP_BRAIN_ID ? { brain: cloudBrainIdentity(docsBrainId) } : {}),
    },
  );
  return { ...h, router };
}

function watchUnavailable(): () => boolean {
  let seen = document.body.textContent?.includes(UNAVAILABLE) ?? false;
  const watcher = new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes)
        if (node.textContent?.includes(UNAVAILABLE)) seen = true;
    if (document.body.textContent?.includes(UNAVAILABLE)) seen = true;
  });
  watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => watcher.disconnect());
  return () => seen;
}

function detailsCard(): HTMLElement {
  return screen.getByRole('region', { name: 'Brain details' });
}

function editor(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Edit URL' });
}

async function saveUrl(h: SettingsSectionHarness, slug: string) {
  await h.user.click(await screen.findByRole('button', { name: 'Edit URL' }));
  const input = await within(editor()).findByRole('textbox', { name: /^URL / });
  await h.user.clear(input);
  await h.user.type(input, slug);
  await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
}

function brainListKey() {
  return settingsKeys(SETTINGS_API_ACCOUNT.userId).brains('ws_acme');
}

function brainListFailed(h: ReturnType<typeof mountBrainSettings>): Promise<void> {
  const cache = h.queries.getQueryCache();
  const brainList = brainListKey();
  return new Promise((resolve) => {
    const settle = () => {
      if (h.queries.getQueryState(brainList)?.status !== 'error') return;
      stop();
      resolve();
    };
    const stop = cache.subscribe(settle);
    settle();
  });
}

function pathname(h: ReturnType<typeof mountBrainSettings>): string | undefined {
  return shownAddress(h.router);
}

test('the unavailable watcher sees the page that a settings address naming no brain shows', async () => {
  const sawUnavailable = watchUnavailable();
  mountBrainSettings('/acme/unknown/?settings=general');

  await vi.waitFor(() => expect(sawUnavailable()).toBe(true));
});

test("a settings address under the open brain's former slug moves to its current address", async () => {
  const sawUnavailable = watchUnavailable();
  const h = mountBrainSettings('/acme/old-docs/~/settings/general');
  openBrainInPage(DOCS_BRAIN_ID);

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme/docs/?settings=general'));
  await screen.findByRole('button', { name: 'Edit URL' });
  expect(within(detailsCard()).getByText('acme/docs')).toBeVisible();
  expect(sawUnavailable()).toBe(false);
});

test('saving a new URL moves the settings page to the new address and shows it, never showing the section unavailable', async () => {
  const h = mountBrainSettings();
  openBrainInPage(DOCS_BRAIN_ID);
  await screen.findByRole('button', { name: 'Edit URL' });
  const sawUnavailable = watchUnavailable();
  await saveUrl(h, 'handbook');

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme/handbook/?settings=general'));
  await vi.waitFor(() => expect(within(detailsCard()).getByText('acme/handbook')).toBeVisible());
  expect(sawUnavailable()).toBe(false);
});

test('saving a new URL over an open note keeps the note, its thread and heading, and the settings over it', async () => {
  const h = mountBrainSettings('/acme/docs/~/notes?thread=t_1&settings=general#goals');
  openBrainInPage(DOCS_BRAIN_ID);
  await screen.findByRole('button', { name: 'Edit URL' });
  await saveUrl(h, 'handbook');

  await vi.waitFor(() =>
    expect(pathname(h)).toBe('/acme/handbook/~/notes?thread=t_1&settings=general'),
  );
  expect(h.router.state.location.hash).toBe('goals');
});

test('a URL change confirmed only by a later list read still moves the page while the dialog asks to check the change', async () => {
  const h = mountBrainSettings();
  openBrainInPage(DOCS_BRAIN_ID);
  await screen.findByRole('button', { name: 'Edit URL' });
  const sawUnavailable = watchUnavailable();
  h.fake.failNext('brains.update', { answer: 'none', applied: true });
  h.fake.failEvery('brains.get', { answer: 'none', applied: false });
  const listRefresh = h.fake.hold('brains.list');
  const listRefetch = h.fake.hold('brains.list');
  await saveUrl(h, 'handbook');
  expect(
    await within(editor()).findByText(
      "Couldn't confirm the change. Check the brain's details before trying again.",
    ),
  ).toBeVisible();
  await listRefresh.reached;
  expect(pathname(h)).toBe('/acme/docs/?settings=general');

  listRefresh.release();
  listRefetch.release();
  await vi.waitFor(() => expect(pathname(h)).toBe('/acme/handbook/?settings=general'));
  expect(sawUnavailable()).toBe(false);
});

test('a URL change whose list refresh fails leaves the settings page working at its old address', async () => {
  const h = mountBrainSettings();
  openBrainInPage(DOCS_BRAIN_ID);
  await screen.findByRole('button', { name: 'Edit URL' });
  const sawUnavailable = watchUnavailable();
  h.fake.failEvery('brains.list', { answer: 'none', applied: false });
  await saveUrl(h, 'handbook');

  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit URL' })).toBeNull());
  await brainListFailed(h);
  await vi.waitFor(() =>
    expect(document.querySelector('output[aria-label="Project list read"]')?.textContent).toBe(
      'error',
    ),
  );
  expect(pathname(h)).toBe('/acme/docs/?settings=general');
  expect(screen.getByRole('button', { name: 'Edit URL' })).toBeVisible();
  expect(sawUnavailable()).toBe(false);
});

test('deleting the brain leaves for the workspace', async () => {
  const h = mountBrainSettings(undefined, 'owner');
  await h.user.click(await screen.findByRole('button', { name: 'Delete brain' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete Docs?' });
  await h.user.type(
    within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
    'Docs{Enter}',
  );

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme'));
});

async function deleteDocs(h: SettingsSectionHarness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Delete brain' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete Docs?' });
  await h.user.type(
    within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
    'Docs{Enter}',
  );
  return dialog;
}

test.for([
  ['answered', null],
  ['unanswered and confirmed by the brain being gone', { answer: 'none', applied: true }],
  ['already gone', { status: 404 }],
] as const)(
  'a deleted brain leaves the workspace list while the list refetch is still out (%s)',
  async ([, failure]) => {
    const h = mountBrainSettings(undefined, 'owner');
    await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive', 'Docs']));
    const sawUnavailable = watchUnavailable();
    if (failure !== null) h.fake.failNext('brains.delete', failure);
    const listRefetch = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(() => listRefetch.release());
    await deleteDocs(h);

    await vi.waitFor(() => expect(pathname(h)).toBe('/acme'));
    await listRefetch.reached;
    await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive']));
    expect(sawUnavailable()).toBe(false);
  },
);

test('a delete that fails leaves the brain listed and the settings page in place', async () => {
  const h = mountBrainSettings(undefined, 'owner');
  await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive', 'Docs']));
  h.fake.failNext('brains.delete', { status: 500 });
  const dialog = await deleteDocs(h);

  expect(
    await within(dialog).findByText(
      "Something went wrong, and this brain wasn't deleted. Try again.",
    ),
  ).toBeVisible();
  expect(listedBrains()).toEqual(['Archive', 'Docs']);
  expect(pathname(h)).toBe('/acme/docs/?settings=general');
});

test('on desktop, a deleted brain keeps its settings page and dialog while its folder is released, and the page leaves with the list already without it', async () => {
  const release = Promise.withResolvers<CloudConvertReleaseResult>();
  const convertRelease = vi.fn(() => release.promise);
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    windowKind: 'main',
    config: { cloudServer: location.origin },
    cloud: {
      getFolderState: async () => null,
      onFolderState: () => () => undefined,
      convertRelease,
    },
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    _resetCloudFolderState();
    _resetAppliedWindowView();
  });
  const h = mountBrainSettings(undefined, 'owner', {}, DESKTOP_BRAIN_ID);
  showCloudBrain();
  await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive', 'Docs']));
  const sawUnavailable = watchUnavailable();
  const listRefetch = h.fake.hold('brains.list', { phase: 'request' });
  onTestFinished(() => listRefetch.release());
  const dialog = await deleteDocs(h);

  await vi.waitFor(() => expect(convertRelease).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive']));
  expect(screen.getByRole('alertdialog', { name: 'Delete Docs?' })).toBe(dialog);
  expect(within(dialog).getByRole('button', { name: 'Deleting' })).toBeTruthy();
  expect(pathname(h)).toBe('/acme/docs/?settings=general');
  expect(sawUnavailable()).toBe(false);

  release.resolve({ ok: true, folder: null });
  await vi.waitFor(() => expect(pathname(h)).toBe('/acme'));
  expect(listedBrains()).toEqual(['Archive']);
  expect(sawUnavailable()).toBe(false);
});

const MORGAN_OWNS_DOCS = [
  {
    userId: 'user_morgan',
    name: 'Morgan Diaz',
    email: 'morgan@example.com',
    role: 'owner',
    workspaceIds: ['ws_acme'],
  },
] as const satisfies SettingsApiBrainSeed['people'];

async function leaveDocs(h: SettingsSectionHarness): Promise<void> {
  await h.user.click(
    await screen.findByRole('button', { name: `More actions for ${SETTINGS_API_ACCOUNT.name}` }),
  );
  await h.user.click(await screen.findByRole('menuitem', { name: 'Leave brain' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Leave Docs?' });
  await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
}

test('leaving a private brain takes it out of the workspace list while the list refetch is still out, and the page leaves for the workspace', async () => {
  const h = mountBrainSettings('/acme/docs/?settings=people', 'editor', {
    audience: 'restricted',
    people: MORGAN_OWNS_DOCS,
  });
  await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive', 'Docs']));
  const sawUnavailable = watchUnavailable();
  const listRefetch = h.fake.hold('brains.list', { phase: 'request' });
  onTestFinished(() => listRefetch.release());

  await leaveDocs(h);

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme'));
  await listRefetch.reached;
  await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)));
  expect(listedBrains()).toEqual(['Archive']);
  expect(sawUnavailable()).toBe(false);
});

test('leaving a brain open to everyone keeps it in the workspace list', async () => {
  const h = mountBrainSettings('/acme/docs/?settings=people', 'editor', {
    audience: 'team',
    people: MORGAN_OWNS_DOCS,
  });
  await vi.waitFor(() => expect(listedBrains()).toEqual(['Archive', 'Docs']));
  const listRefetch = h.fake.hold('brains.list', { phase: 'request' });
  onTestFinished(() => listRefetch.release());

  await leaveDocs(h);

  expect(await screen.findByText(exactTextContent('You left Docs'))).toBeTruthy();
  await listRefetch.reached;
  await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)));
  expect(listedBrains()).toEqual(['Archive', 'Docs']);
  expect(pathname(h)).toBe('/acme/docs/?settings=people');
});

test("the transfer dialog's See who has access now opens the brain's People and access page", async () => {
  const h = mountBrainSettings(undefined, 'owner', {
    audience: 'restricted',
    people: [
      {
        userId: 'user_morgan',
        name: 'Morgan Diaz',
        email: 'morgan@example.com',
        role: 'viewer',
        workspaceIds: ['ws_acme'],
      },
    ],
    workspaces: [{ workspaceId: 'ws_globex', name: 'Globex', alias: 'globex', role: 'owner' }],
  });
  await h.user.click(await screen.findByRole('button', { name: 'Transfer to another workspace' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Transfer Docs?' });

  await h.user.click(await within(dialog).findByRole('link', { name: 'See who has access now' }));

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme/docs/?settings=people'));
});

function giveUrl(h: SettingsSectionHarness, brainId: string, alias: string): void {
  const state = h.fake.brains.get(brainId);
  if (state === undefined) throw new Error(`the fake has no brain ${brainId}`);
  state.brain = { ...state.brain, alias };
}

async function failRenameOfDocsFromArchive(h: ReturnType<typeof mountBrainSettings>) {
  await h.user.click(await screen.findByRole('button', { name: 'Edit name' }));
  const dialog = await screen.findByRole('dialog', { name: 'Edit name' });
  const field = within(dialog).getByRole('textbox', { name: 'Name' });
  await h.user.clear(field);
  await h.user.type(field, 'Field guide');
  h.fake.failNext('brains.update', { status: 503 });
  const held = h.fake.hold('brains.update');
  onTestFinished(held.release);
  await h.user.keyboard('{Enter}');
  await held.reached;
  await act(() => h.router.navigate({ href: '/acme/archive/' }));
  held.release();
  const notice = await screen.findByRole('dialog', { name: 'Not saved' });
  return within(notice).findByRole('button', { name: 'Open' });
}

test("a failed save's Open goes to the brain it was in, after another brain takes that brain's URL", async () => {
  const h = mountBrainSettings();
  const open = await failRenameOfDocsFromArchive(h);
  giveUrl(h, DOCS_BRAIN_ID, 'handbook');
  giveUrl(h, ARCHIVE_BRAIN_ID, 'docs');

  await h.user.click(open);

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme/handbook/?settings=general'));
});

test("a failed save's Open goes to the workspace's Storage when the brain it was in is gone", async () => {
  const h = mountBrainSettings();
  const open = await failRenameOfDocsFromArchive(h);
  h.fake.brains.delete(DOCS_BRAIN_ID);
  giveUrl(h, ARCHIVE_BRAIN_ID, 'docs');

  await h.user.click(open);

  await vi.waitFor(() => expect(pathname(h)).toBe('/acme/~/settings/storage'));
});

test("a failed save's Open leaves the window where its reader went while the brain was being looked up", async () => {
  const h = mountBrainSettings();
  const open = await failRenameOfDocsFromArchive(h);
  const lookup = h.fake.hold('brains.list');
  onTestFinished(lookup.release);
  await h.user.click(open);
  await lookup.reached;

  await act(() => h.router.navigate({ href: '/acme/archive/~/plan' }));
  const reads = h.fake.requests.length;
  lookup.release();

  await vi.waitFor(() => expect(h.queries.isFetching({ queryKey: brainListKey() })).toBe(0));
  expect(pathname(h)).toBe('/acme/archive/~/plan');
  expect(h.fake.requests).toHaveLength(reads);
});
