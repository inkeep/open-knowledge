import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createQueryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { resetWorkspaceStorageNoticeForTests } from '@/lib/workspace-storage-notice';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { ShellWorkspace } from './shell-lists';
import { WorkspaceStorageNotice } from './WorkspaceStorageNotice';

const GB = 1_000_000_000;
const WORKSPACE_ID = 'wsp_acme';
const BRAIN_ID = '6f1d8c2b-4e3a-4b7d-9a5c-1e0f2d3b4c6a';

const OWNER: ShellWorkspace = {
  workspaceId: WORKSPACE_ID,
  name: 'Acme',
  alias: 'acme',
  createdAt: '2026-01-01T00:00:00.000Z',
  sharesName: false,
  canManageBilling: true,
  canUpdate: true,
  canManageMembers: true,
};

const MEMBER: ShellWorkspace = {
  ...OWNER,
  canManageBilling: false,
  canUpdate: false,
  canManageMembers: false,
};

const CREATOR: SettingsApiWorkspaceSeed['plan'] = {
  id: PLAN_IDS.creator,
  name: 'Creator',
  trial: null,
};
const TEAM: SettingsApiWorkspaceSeed['plan'] = {
  id: PLAN_IDS.teamsPro,
  name: 'Teams Pro',
  trial: null,
};
const MAX: SettingsApiWorkspaceSeed['plan'] = { id: PLAN_IDS.max, name: 'Max', trial: null };

function storage(
  text: number,
  files: number,
  limits = { documentStorage: 2 * GB, assetStorage: 10 * GB },
): Pick<SettingsApiOptions, 'workspaces' | 'privateBrains'> {
  return {
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', usageLimits: limits }],
    privateBrains: [{ brainId: BRAIN_ID, workspaceId: WORKSPACE_ID, storedBytes: { text, files } }],
  };
}

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  client?.clear();
  client = undefined;
  installed?.uninstall();
  installed = undefined;
  window.localStorage.clear();
  resetWorkspaceStorageNoticeForTests();
});

function mountNotice(
  workspace: ShellWorkspace,
  answer: Pick<SettingsApiOptions, 'workspaces' | 'privateBrains'>,
  plan?: SettingsApiWorkspaceSeed['plan'],
  subscribed = plan?.id !== PLAN_IDS.creator,
) {
  const listed = plan ?? TEAM;
  const listedWorkspace = {
    ...workspace,
    kind:
      listed.id === PLAN_IDS.creator || listed.id === PLAN_IDS.max
        ? ('personal' as const)
        : ('team' as const),
    plan: listed,
    billing: subscribed ? { status: 'subscribed', endsAt: null } : null,
  };
  installed ??= installSettingsApi(answer);
  client = createQueryClient();
  const root = createRootRoute({
    component: () => (
      <WorkspaceStorageNotice accountId={SETTINGS_API_ACCOUNT.userId} workspace={listedWorkspace} />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/acme'] }),
  });
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const storageReads = () =>
  installed?.requests.filter(
    (request) =>
      request.operation === 'workspaces.get' &&
      request.params.workspaceId === WORKSPACE_ID &&
      request.params.includeUsage === 'true',
  ).length ?? 0;

const storageRouteReads = () =>
  installed?.requests.filter((request) =>
    /\/storage(\/brains)?$/.test(new URL(request.url, window.location.origin).pathname),
  ) ?? [];

async function settled(readsBefore: number) {
  await waitFor(() => {
    expect(storageReads()).toBeGreaterThan(readsBefore);
    expect(
      client?.getQueryState(settingsKeys(SETTINGS_API_ACCOUNT.userId).workspaceUsage(WORKSPACE_ID))
        ?.status,
    ).toBe('success');
  });
}

describe('the over-limit banner on workspace Home', () => {
  test('a subscribed team owner sees which limit is over, can talk to sales, and can dismiss the warning', async () => {
    mountNotice(OWNER, storage(GB, 12 * GB), TEAM);

    const banner = await screen.findByRole('status');
    expect(banner.textContent).toContain('Acme is over its asset storage limit.');
    expect(screen.getByRole('link', { name: 'Talk to sales' }).getAttribute('href')).toBe(
      'mailto:sales@openknowledge.com',
    );
    expect(storageReads()).toBe(1);
    expect(storageRouteReads()).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();

    const readsBefore = storageReads();
    cleanup();
    client?.clear();
    mountNotice(OWNER, storage(GB, 12 * GB), TEAM);
    await settled(readsBefore);
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('a member over both limits sees which limits are over and See storage, never a billing action', async () => {
    mountNotice(
      MEMBER,
      storage(11 * GB, 51 * GB, { documentStorage: 10 * GB, assetStorage: 50 * GB }),
    );

    const banner = await screen.findByRole('status');
    expect(banner.querySelector('p')?.textContent).toBe('Acme is over its storage limits.');
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['See storage']);
    expect(screen.getByRole('link', { name: 'See storage' }).getAttribute('href')).toBe(
      '/acme/~/settings/storage',
    );
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
  });

  test('a workspace within its limits shows no banner', async () => {
    mountNotice(OWNER, storage(GB, GB), TEAM);

    await settled(0);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('the over-limit banner on the top personal plan', () => {
  test('an owner on Max sees See storage, never Talk to sales or Upgrade', async () => {
    mountNotice(
      OWNER,
      storage(GB, 51 * GB, { documentStorage: 10 * GB, assetStorage: 50 * GB }),
      MAX,
    );

    expect((await screen.findByRole('status')).textContent).toContain(
      'Acme is over its asset storage limit.',
    );
    await waitFor(() =>
      expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['See storage']),
    );
    expect(screen.getByRole('link', { name: 'See storage' }).getAttribute('href')).toBe(
      '/acme/~/settings/storage',
    );
  });
});

describe('the close-to-limit warning on workspace Home', () => {
  test('a subscribed team owner at 92% of the asset limit is warned and can talk to sales', async () => {
    mountNotice(OWNER, storage(GB, 9.2 * GB), TEAM);

    const banner = await screen.findByRole('status');
    expect(banner.querySelector('p')?.textContent).toBe(
      'Acme is close to its asset storage limit.',
    );
    expect(screen.getByRole('link', { name: 'Talk to sales' }).getAttribute('href')).toBe(
      'mailto:sales@openknowledge.com',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('a member close to both limits is warned about both and offered See storage', async () => {
    mountNotice(MEMBER, storage(1.9 * GB, 9.5 * GB));

    const banner = await screen.findByRole('status');
    expect(banner.querySelector('p')?.textContent).toBe('Acme is close to its storage limits.');
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['See storage']);
  });

  test.each([
    ['near', 9.5 * GB, 'Acme is close to its asset storage limit.'],
    ['over', 10.5 * GB, 'Acme is over its asset storage limit.'],
  ])('a cardless Teams Pro owner %s the limit can see storage', async (_, used, message) => {
    mountNotice(OWNER, storage(GB, used), TEAM, false);

    const banner = await screen.findByRole('status');
    expect(banner.textContent).toContain(message);
    expect(screen.getByRole('link', { name: 'See storage' }).getAttribute('href')).toBe(
      '/acme/~/settings/storage',
    );
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
  });

  test('a Creator owner near the limit still has the Upgrade action', async () => {
    mountNotice(OWNER, storage(GB, 9.5 * GB), CREATOR);

    expect((await screen.findByRole('link', { name: 'Upgrade' })).getAttribute('href')).toBe(
      '/acme/~/settings/billing',
    );
    expect(screen.queryByRole('link', { name: 'Talk to sales' })).toBeNull();
  });

  test('a workspace under 90% of both limits shows no warning', async () => {
    mountNotice(OWNER, storage(1.7 * GB, 8.9 * GB), TEAM);

    await settled(0);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
