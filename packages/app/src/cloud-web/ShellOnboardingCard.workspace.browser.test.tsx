import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { MutationObserver, QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { invitationCreation, workspaceActionOptions } from '@/lib/data/workspace-actions';
import { createOnboardingCardStore } from '@/lib/onboarding-card-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { WorkspaceOnboardingCard } from './ShellOnboardingCard';
import { shellQueries, shellSettingsWriteHost } from './shell-data';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'member' as const };
const HANDBOOK = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  storedBytes: { text: 0, files: 0 },
};

let fake: SettingsApiFake | undefined;

beforeEach(() => page.viewport(1280, 800));

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  fake?.uninstall();
  fake = undefined;
  __resetPageListCacheForTests();
  localStorage.clear();
});

const checklist = () => page.getByRole('region', { name: 'Get set up' });
const rows = () =>
  checklist()
    .getByRole('listitem')
    .elements()
    .map((row) => row.textContent);

function renderCard() {
  const agents = createOnboardingCardStore(undefined);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ShellSidebarProvider>
          <WorkspaceOnboardingCard
            accountId={SETTINGS_API_ACCOUNT.id}
            workspaceId={ACME.workspaceId}
            agentsStore={agents}
          />
        </ShellSidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return agents;
}

const ME = {
  ...SETTINGS_API_ACCOUNT,
  userId: SETTINGS_API_ACCOUNT.id,
  role: 'owner',
  status: 'active',
  removedAt: null,
} as const;
const OWNED_ACME = { ...ACME, role: 'owner' as const, members: [ME] };
const SENT = {
  kind: 'workspace',
  id: 'inv_sent',
  email: 'jane@example.com',
  role: 'member',
  status: 'pending',
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  brains: [],
} as const;

async function sendInvitation() {
  const scope = {
    layer: 'workspace',
    accountId: SETTINGS_API_ACCOUNT.id,
    workspaceId: ACME.workspaceId,
  } as const;
  await new MutationObserver(
    queryClient,
    workspaceActionOptions(
      shellSettingsWriteHost(SETTINGS_API_ACCOUNT.id),
      invitationCreation,
      scope,
    ),
  ).mutate({ email: 'jane@example.com', role: 'member', brains: [] });
}

test('asks an owner with nobody else in the workspace to invite someone', async () => {
  fake = installSettingsApi({ workspaces: [OWNED_ACME] });
  renderCard();
  await expect
    .poll(rows)
    .toEqual(['Create a brain', 'Create a file', 'Invite someone', 'Use with agents']);
});

test('checks off Invite someone for a workspace with an invitation waiting', async () => {
  fake = installSettingsApi({ workspaces: [{ ...OWNED_ACME, invitations: [SENT] }] });
  renderCard();
  await expect
    .poll(rows)
    .toEqual(['Create a brain', 'Create a file', 'Completed: Invite someone', 'Use with agents']);
});

test('checks off Invite someone for a workspace that already has another member', async () => {
  const jane = {
    ...ME,
    userId: 'usr_jane',
    name: 'Jane Doe',
    email: 'jane@example.com',
    role: 'member',
  } as const;
  fake = installSettingsApi({ workspaces: [{ ...OWNED_ACME, members: [ME, jane] }] });
  renderCard();
  await expect
    .poll(rows)
    .toEqual(['Create a brain', 'Create a file', 'Completed: Invite someone', 'Use with agents']);
});

test('checks off Invite someone once an invitation is sent', async () => {
  fake = installSettingsApi({ workspaces: [OWNED_ACME] });
  renderCard();
  await expect.poll(rows).toContain('Invite someone');

  await sendInvitation();

  await expect.poll(rows).toContain('Completed: Invite someone');
});

test('asks a member who can invite to invite someone, and checks it off once they send one', async () => {
  fake = installSettingsApi({
    workspaces: [{ ...ACME, canInviteMembers: true, members: [{ ...ME, role: 'member' }] }],
  });
  renderCard();
  await expect
    .poll(rows)
    .toEqual(['Create a brain', 'Create a file', 'Invite someone', 'Use with agents']);

  await sendInvitation();

  await expect.poll(rows).toContain('Completed: Invite someone');
});

test('keeps Invite someone unchecked and counted when the invitations cannot be read', async () => {
  fake = installSettingsApi({ workspaces: [OWNED_ACME] });
  fake.failEvery('workspaces.invitations.list', { status: 403 });
  renderCard();

  await expect
    .poll(rows)
    .toEqual(['Create a brain', 'Create a file', 'Invite someone', 'Use with agents']);
  await expect.element(checklist().getByText('0 / 4')).toBeVisible();
});

test('checks off Invite someone from the members list when the invitations cannot be read', async () => {
  fake = installSettingsApi({
    workspaces: [
      {
        ...OWNED_ACME,
        members: [
          ME,
          {
            ...ME,
            userId: 'usr_jane',
            name: 'Jane Doe',
            email: 'jane@example.com',
            role: 'member',
          },
        ],
      },
    ],
  });
  fake.failEvery('workspaces.invitations.list', { status: 403 });
  renderCard();

  await expect.poll(rows).toContain('Completed: Invite someone');
});

test('checks off Invite someone from a pending invitation when the members cannot be read', async () => {
  fake = installSettingsApi({
    workspaces: [
      {
        ...OWNED_ACME,
        invitations: [
          {
            kind: 'workspace',
            id: 'inv_kai',
            email: 'kai@example.com',
            role: 'member',
            status: 'pending',
            createdAt: '2026-10-21T12:00:00.000Z',
            expiresAt: '2026-11-04T12:00:00.000Z',
            brains: [],
          },
        ],
      },
    ],
  });
  fake.failEvery('workspaces.members.list', { status: 403 });
  renderCard();

  await expect.poll(rows).toContain('Completed: Invite someone');
});

function savedFileStep(): boolean {
  return Object.values({ ...localStorage }).some((saved) => saved.includes('"file":true'));
}

function savedCompleted(): boolean {
  return Object.values({ ...localStorage }).some((saved) => saved.includes('"completed":true'));
}

function requestsFor(...operations: readonly string[]) {
  return (fake?.requests ?? []).filter(({ operation }) => operations.includes(operation));
}

test('reads one small page of members and invitations to prove someone else belongs', async () => {
  const others = Array.from({ length: 60 }, (_, index) => ({
    ...ME,
    userId: `usr_person_${index}`,
    name: `Person ${index}`,
    email: `person${index}@example.com`,
    role: 'member' as const,
  }));
  fake = installSettingsApi({ workspaces: [{ ...OWNED_ACME, members: [ME, ...others] }] });
  renderCard();

  await expect.poll(rows).toContain('Completed: Invite someone');
  expect(requestsFor('workspaces.members.list').map(({ params }) => params.limit)).toEqual(['2']);
  expect(requestsFor('workspaces.invitations.list').map(({ params }) => params.limit)).toEqual([
    '1',
  ]);
});

test('reads nothing for the checklist in a workspace where you cannot create brains', async () => {
  fake = installSettingsApi({
    workspaces: [{ ...ACME, canCreateBrains: false, members: [{ ...ME, role: 'member' }] }],
  });
  renderCard();
  await expect
    .poll(() => queryClient.getQueryState(shellQueries(ME.userId).workspaces().queryKey)?.status)
    .toBe('success');
  await expect.poll(() => queryClient.isFetching()).toBe(0);

  expect(checklist().query()).toBeNull();
  expect(
    requestsFor('workspaces.get', 'workspaces.members.list', 'workspaces.invitations.list'),
  ).toEqual([]);
});

function savedChecklistOpened(): boolean {
  return Object.values({ ...localStorage }).some((saved) => saved.includes('"initialized":true'));
}

test('a first file made while the invite reads are pending still opens the checklist', async () => {
  fake = installSettingsApi({ workspaces: [OWNED_ACME], brains: [HANDBOOK] });
  const held = fake.hold('workspaces.members.list');
  openHandbook();
  listFiles();
  renderCard();
  await held.reached;
  await expect.poll(savedChecklistOpened).toBe(true);

  listFiles('note');
  held.release();

  await expect
    .poll(rows)
    .toEqual([
      'Completed: Create a brain',
      'Completed: Create a file',
      'Invite someone',
      'Use with agents',
    ]);
});

test('leaves Invite someone off for a member who cannot invite', async () => {
  fake = installSettingsApi({ workspaces: [{ ...ACME, members: [{ ...ME, role: 'member' }] }] });
  renderCard();
  await expect.poll(rows).toEqual(['Create a brain', 'Create a file', 'Use with agents']);
});

function publishList(confirmed: boolean, documentPaths: readonly string[]) {
  setPageListCache({
    pages: new Set(documentPaths),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    confirmed,
  });
}

function listFiles(...documentPaths: readonly string[]) {
  publishList(true, documentPaths);
}

function openHandbook(workspaceId: string = ACME.workspaceId) {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: SETTINGS_API_ACCOUNT.id,
      },
      workspaceId,
      brainId: parseCloudBrainId(HANDBOOK.brainId) ?? expect.unreachable('the brain id parses'),
    },
    name: HANDBOOK.name,
  });
}

test('checks off the first file in the open brain before the workspace usage counts it', async () => {
  fake = installSettingsApi({ workspaces: [ACME], brains: [HANDBOOK] });
  openHandbook();
  listFiles();
  const agents = renderCard();
  await expect.element(checklist()).toBeVisible();
  await expect
    .poll(rows)
    .toEqual(['Completed: Create a brain', 'Create a file', 'Use with agents']);
  agents.markStepComplete('usedAgents');

  listFiles('note');

  await expect.element(page.getByRole('status')).toHaveTextContent("You're all set up!");
  expect(savedCompleted()).toBe(true);
});

async function loadAcmeShellData() {
  const queries = shellQueries(SETTINGS_API_ACCOUNT.id);
  await Promise.all([
    queryClient.fetchQuery(queries.workspaces()),
    queryClient.fetchQuery(queries.brains(ACME.workspaceId)),
    queryClient.fetchQuery(queries.workspaceUsage(ACME.workspaceId)),
  ]);
}

test('does not read the invite lists for a workspace whose checklist never started', async () => {
  fake = installSettingsApi({ workspaces: [OWNED_ACME], brains: [HANDBOOK] });
  await loadAcmeShellData();
  openHandbook();
  listFiles('note');
  renderCard();
  await expect.poll(savedFileStep).toBe(true);

  expect(
    fake.requests.filter(
      ({ operation }) =>
        operation === 'workspaces.members.list' || operation === 'workspaces.invitations.list',
    ),
  ).toEqual([]);
});

test('an open brain whose list the server has not confirmed does not open the checklist', async () => {
  fake = installSettingsApi({ workspaces: [ACME], brains: [HANDBOOK] });
  await loadAcmeShellData();
  openHandbook();
  publishList(false, []);
  renderCard();
  expect(checklist().query()).toBeNull();

  listFiles();

  await expect.element(checklist()).toBeVisible();
});

test("an open brain from another workspace does not count toward this workspace's checklist", async () => {
  fake = installSettingsApi({ workspaces: [ACME], brains: [HANDBOOK] });
  await loadAcmeShellData();
  openHandbook('ws_elsewhere');
  listFiles('note');
  renderCard();

  await expect.element(checklist()).toBeVisible();
  await expect
    .poll(rows)
    .toEqual(['Completed: Create a brain', 'Create a file', 'Use with agents']);
});
