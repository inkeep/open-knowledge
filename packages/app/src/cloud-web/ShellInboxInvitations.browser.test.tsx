import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { sidebarBrainNames } from './shell-brain-tree.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const INVITATION_TO_NORTHWIND = {
  kind: 'workspace' as const,
  id: 'inv-ws_northwind',
  workspaceId: 'ws_northwind',
  workspaceAlias: 'northwind',
  workspaceName: 'Northwind',
  invitedBy: {
    userId: 'user-inviter',
    name: 'Ada Park',
    image: null,
    email: 'inviter@example.test',
  },
  email: 'sam@example.com',
  role: 'member' as const,
  status: 'pending',
  acceptedByYou: false,
  workspaceRole: 'member' as const,
  brains: [],
  member: false,
  createdAt: '2026-12-01T12:00:00.000Z',
  expiresAt: '2027-01-01T12:00:00.000Z',
};

afterEach(() => {
  act(() => {
    toast.clearAll();
  });
  cleanupCloudWeb();
});

test('Join on an invitation in the inbox takes you into the workspace you joined, with focus on its heading', async () => {
  const { shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  renderWithI18n(<BaseToaster />);
  await shownAt('/acme');

  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');
  await userEvent.click(await within(popover).findByRole('button', { name: 'Join Northwind' }));

  await shownAt('/northwind');
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('data-slot')).toBe('arrival-heading'),
  );
  expect(document.activeElement?.closest('[data-testid="inbox-popover"]')).toBeNull();
  await screen.findByRole('dialog', {
    name: 'You accepted the invitation to Northwind.',
  });
});

test('Join refused because the workspace is read-only keeps the invitation in the inbox and says it still works', async () => {
  const { fake, router } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByTestId('notification-bell');
  fake.failNext('me.invitations.accept', {
    status: 409,
    code: 'WORKSPACE_READ_ONLY',
    data: { reasons: ['workspace_read_only'] },
  });

  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');
  await userEvent.click(await within(popover).findByRole('button', { name: 'Join Northwind' }));

  expect(await within(popover).findByRole('alert')).toHaveTextContent(
    'Northwind is read-only until a workspace owner subscribes. Your invitation still works once they do.',
  );
  expect(within(popover).getByRole('button', { name: 'Join Northwind' })).toBeTruthy();
  expect(router.state.location.pathname).toBe('/acme');
});

test('Join waits on the access page until the joined workspace is listed, then moves focus to the heading of the page it lands on', async () => {
  const { fake, shownAt, router } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await shownAt('/acme');
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');
  const accept = fake.hold('me.invitations.accept');
  await userEvent.click(await within(popover).findByRole('button', { name: 'Join Northwind' }));
  await accept.reached;
  await waitFor(() =>
    expect(fake.workspaces.map((workspace) => workspace.id)).toContain('ws_northwind'),
  );
  const joined = fake.workspaces.filter((workspace) => workspace.id === 'ws_northwind');
  fake.workspaces = fake.workspaces.filter((workspace) => workspace.id !== 'ws_northwind');
  accept.release();

  const waiting = await screen.findByRole('heading', {
    name: 'Your workspace access is being applied',
  });
  await waitFor(() => expect(document.activeElement).toBe(waiting));
  fake.workspaces = [...fake.workspaces, ...joined];

  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/northwind'), {
    timeout: 6_000,
  });
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('data-slot')).toBe('arrival-heading'),
  );
  expect(document.activeElement?.textContent).toContain('Welcome to OpenKnowledge');
}, 15_000);

const DOCS = {
  brainId: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w8',
  workspaceId: ACME.workspaceId,
  name: 'Docs',
  alias: 'docs',
};
const ROADMAP_ID = 'brn_01hzx3k8m2n4p6q8r0s2t4v6w9';
const INVITATION_TO_ROADMAP = {
  ...INVITATION_TO_NORTHWIND,
  id: 'inv-ws_acme',
  workspaceId: ACME.workspaceId,
  workspaceAlias: ACME.alias,
  workspaceName: ACME.name,
  member: true,
  brains: [{ brainId: ROADMAP_ID, role: 'viewer' as const, name: 'Roadmap' }],
};

function grantRoadmap(fake: SettingsApiFake): void {
  const docs = fake.brains.get(DOCS.brainId);
  if (docs === undefined) throw new Error('Docs was not seeded');
  fake.brains.set(ROADMAP_ID, {
    ...docs,
    brain: {
      ...docs.brain,
      id: ROADMAP_ID,
      name: 'Roadmap',
      alias: 'roadmap',
    },
  });
}

test('Join keeps joining until the brain list is read again, so the joined brain is in the sidebar when the join is confirmed', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [DOCS],
    invitationsForYou: [INVITATION_TO_ROADMAP],
  });
  renderWithI18n(<BaseToaster />);
  await shownAt('/acme');
  await waitFor(() => expect(sidebarBrainNames()).toEqual(['Docs']));
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');
  const accept = fake.hold('me.invitations.accept', { phase: 'answer' });
  onTestFinished(() => accept.release());
  await userEvent.click(await within(popover).findByRole('button', { name: 'Join Acme' }));
  await accept.reached;
  grantRoadmap(fake);
  const reread = fake.hold('brains.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  accept.release();
  await Promise.race([
    reread.reached,
    screen.findByRole('dialog', { name: 'You accepted the invitation to Acme.' }),
  ]);

  expect(screen.queryByRole('dialog', { name: 'You accepted the invitation to Acme.' })).toBeNull();
  expect(within(popover).getByRole('button', { name: 'Joining Acme' })).toBeTruthy();
  reread.release();
  await screen.findByRole('dialog', { name: 'You accepted the invitation to Acme.' });
  await waitFor(() => expect(sidebarBrainNames()).toEqual(['Docs', 'Roadmap']));
});

test('Join keeps the invitation and its Joining state on screen when the inbox is read again before the brain list', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [DOCS],
    invitationsForYou: [INVITATION_TO_ROADMAP],
  });
  renderWithI18n(<BaseToaster />);
  await shownAt('/acme');
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');
  const accept = fake.hold('me.invitations.accept', { phase: 'answer' });
  onTestFinished(() => accept.release());
  await userEvent.click(await within(popover).findByRole('button', { name: 'Join Acme' }));
  await accept.reached;
  grantRoadmap(fake);
  const reread = fake.hold('brains.list', { phase: 'request' });
  onTestFinished(() => reread.release());
  accept.release();
  await Promise.race([
    reread.reached,
    screen.findByRole('dialog', { name: 'You accepted the invitation to Acme.' }),
  ]);

  await act(() =>
    queryClient.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).invitationsForYou(),
    }),
  );

  expect(
    queryClient.getQueryData<{ items: readonly unknown[] }>(
      settingsKeys(SETTINGS_API_ACCOUNT.userId).invitationsForYou(),
    )?.items.length,
  ).toBe(0);
  expect(screen.queryByRole('dialog', { name: 'You accepted the invitation to Acme.' })).toBeNull();
  expect(within(popover).getByRole('button', { name: 'Joining Acme' })).toBeTruthy();
  expect(screen.getByTestId('inbox-join-status').textContent).toBe('Joining Acme…');
  reread.release();
  await screen.findByRole('dialog', { name: 'You accepted the invitation to Acme.' });
  await waitFor(() => expect(screen.queryByTestId('inbox-invitations')).toBeNull());
});

test.for(['still out', 'failing'] as const)(
  'after Join reports, the accepted invitation is no longer offered while the inbox read is %s',
  async (reread) => {
    const { fake, shownAt } = renderCloudWebAt('/acme', {
      workspaces: [ACME],
      brains: [DOCS],
      invitationsForYou: [INVITATION_TO_ROADMAP],
    });
    renderWithI18n(<BaseToaster />);
    await shownAt('/acme');
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = await screen.findByTestId('inbox-popover');
    const join = await within(popover).findByRole('button', { name: 'Join Acme' });
    if (reread === 'still out') {
      const held = fake.hold('me.invitations.list', { phase: 'request' });
      onTestFinished(() => held.release());
    } else onTestFinished(fake.failEvery('me.invitations.list', { status: 500 }));

    await userEvent.click(join);
    await screen.findByRole('dialog', {
      name: 'You accepted the invitation to Acme.',
    });

    expect(within(popover).queryByRole('button', { name: 'Join Acme' })).toBeNull();
    expect(screen.queryByTestId('inbox-invitations')).toBeNull();
    if (reread === 'failing')
      await waitFor(
        () =>
          expect(
            queryClient.getQueryState(settingsKeys(SETTINGS_API_ACCOUNT.userId).invitationsForYou())
              ?.status,
          ).toBe('error'),
        { timeout: 5_000 },
      );
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
  },
);

test('Decline takes the invitation out of the inbox once declined, before the inbox is read again', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  renderWithI18n(<BaseToaster />);
  await shownAt('/acme');
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');
  const decline = await within(popover).findByRole('button', {
    name: 'Decline the invitation to Northwind',
  });
  const reread = fake.hold('me.invitations.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  await userEvent.click(decline);
  await reread.reached;

  const operations = fake.requests.map((request) => request.operation);
  expect(operations.lastIndexOf('me.invitations.decline')).toBeLessThan(
    operations.lastIndexOf('me.invitations.list'),
  );
  await screen.findByRole('dialog', {
    name: 'You declined the invitation to Northwind.',
  });
  await waitFor(() =>
    expect(
      within(popover).queryByRole('button', { name: 'Decline the invitation to Northwind' }),
    ).toBeNull(),
  );
});

test('Decline that fails keeps the invitation in the inbox and names the failure', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await shownAt('/acme');
  fake.failNext('me.invitations.decline', { status: 500 });
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const popover = await screen.findByTestId('inbox-popover');

  await userEvent.click(
    await within(popover).findByRole('button', { name: 'Decline the invitation to Northwind' }),
  );

  expect((await within(popover).findByRole('alert')).textContent).toBe(
    "Couldn't decline the invitation to Northwind. Try again.",
  );
  expect(
    within(popover).getByRole('button', { name: 'Decline the invitation to Northwind' }),
  ).toBeTruthy();
});
