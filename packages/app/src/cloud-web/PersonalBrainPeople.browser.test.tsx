import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { screen, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { sharedDocument } from '@/lib/data/brain-document-shares.test-helper';
import type {
  SettingsApiDocumentShare,
  SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { brainSettingsRoutes, shownAddress } from './brain-settings-routes.test-helper';

const NOTES_ID = '3d6b1f0a-8c2e-4f5a-9b7d-1e0c2a4f6b8d';
const OWNER = {
  id: 'user_alex_00000000000000000000000',
  name: 'Alex Kim',
  image: null,
  email: 'alex@acme.test',
} as const;

type ShareRecipient =
  | Pick<Extract<SettingsApiDocumentShare, { kind: 'member' }>, 'kind' | 'user'>
  | Pick<Extract<SettingsApiDocumentShare, { kind: 'guest' }>, 'kind' | 'user'>;

function share(
  documentId: string,
  person: ShareRecipient,
  name: string,
  sharedAt: string,
): SettingsApiDocumentShare {
  return {
    document: sharedDocument(NOTES_ID, documentId, `Plans/${name}`),
    ...person,
    role: 'viewer',
    sharedBy: OWNER,
    etag: '"grant_1"',
    sharedAt,
    createdAt: sharedAt,
  };
}

const SHARES = [
  share(
    '00000000-0000-4000-8000-000000000001',
    {
      kind: 'guest',
      user: {
        id: 'user_ravi_00000000000000000000000',
        name: 'Ravi Menon',
        image: null,
        email: 'ravi@vendor.test',
      },
    },
    'Launch',
    '2026-11-21T10:00:00.000Z',
  ),
  share(
    '00000000-0000-4000-8000-000000000002',
    {
      kind: 'guest',
      user: {
        id: 'user_gia_000000000000000000000000',
        name: 'Gia Outside',
        image: null,
        email: 'gia@outside.test',
      },
    },
    'Budget',
    '2026-11-20T10:00:00.000Z',
  ),
];

function mountPersonalBrainSettings(
  section: string,
  workspace: Partial<SettingsApiWorkspaceSeed> = {},
  shares: SettingsApiDocumentShare[] = SHARES,
) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    routeTree: root.addChildren([brainSettingsRoutes(root)]),
    history: createMemoryHistory({ initialEntries: [`/alex/notes/?settings=${section}`] }),
    trailingSlash: 'preserve',
  });
  const h = mountSettingsSection(() => <RouterProvider router={router} />, {
    workspaces: [
      {
        workspaceId: 'ws_alex',
        name: 'Alex Kim',
        alias: 'alex',
        role: 'owner',
        kind: 'personal',
        ...workspace,
      },
    ],
    brains: [
      {
        brainId: NOTES_ID,
        workspaceId: 'ws_alex',
        name: 'Notes',
        alias: 'notes',
        role: 'owner',
      },
    ],
    documentShares: { [NOTES_ID]: shares },
  });
  return { ...h, pathname: () => shownAddress(router) };
}

test("a Personal brain's People and access lists the files shared from it, without marking everyone a Guest", async () => {
  const h = mountPersonalBrainSettings('people');

  const table = await screen.findByRole('table', { name: 'Shared files' });
  const rows = within(table).getAllByRole('row').slice(1);
  const people = ['Ravi Menon', 'Gia Outside'];
  expect(rows.map((row) => people.find((name) => within(row).queryByText(name) !== null))).toEqual(
    people,
  );
  expect(within(table).getByText('ravi@vendor.test')).toBeTruthy();
  expect(within(table).getByRole('link', { name: 'Launch' }).getAttribute('href')).toBe(
    '/alex/notes/#/Plans/Launch.md',
  );
  expect(within(table).getByRole('link', { name: 'Budget' }).getAttribute('href')).toBe(
    '/alex/notes/#/Plans/Budget.md',
  );
  expect(within(table).queryByText('Guest')).toBeNull();
  expect(screen.queryByText(/Guests are people outside/)).toBeNull();
  expect(h.pathname()).toBe('/alex/notes/?settings=people');
});

test("a Personal brain's People and access lists its shares from the brain list, without waiting on the brain's own read", async () => {
  const h = mountPersonalBrainSettings('people');
  const detail = h.fake.hold('brains.get');
  onTestFinished(detail.release);

  const table = await screen.findByRole('table', { name: 'Shared files' });
  expect(within(table).getByRole('link', { name: 'Launch' })).toBeTruthy();
  expect(h.pathname()).toBe('/alex/notes/?settings=people');
});

test('a Personal brain with no file shared directly says so', async () => {
  mountPersonalBrainSettings('people', {}, []);

  expect(await screen.findByText('No shared files yet')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Shared files' })).toBeTruthy();
  expect(screen.queryByRole('table', { name: 'Shared files' })).toBeNull();
});

test('a Personal brain whose owner cannot remove file shares opens General instead of an empty page', async () => {
  const h = mountPersonalBrainSettings('people', {
    access: { state: 'read_only', readOnlyAt: '2026-11-01T00:00:00.000Z' },
  });

  await vi.waitFor(() => expect(h.pathname()).toBe('/alex/notes/?settings=general'));
  expect(screen.queryByRole('table', { name: 'Shared files' })).toBeNull();
});
