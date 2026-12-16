import { act, screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { AccountWorkspacesSection } from './AccountWorkspacesSection';

const OWNER = {
  userId: SETTINGS_API_ACCOUNT.userId,
  name: SETTINGS_API_ACCOUNT.name,
  email: SETTINGS_API_ACCOUNT.email,
  role: 'admin,owner',
  status: 'active',
  removedAt: null,
} as const;

const OTHER_OWNER = {
  ...OWNER,
  userId: 'user_other',
  name: 'Other Owner',
  email: 'other@acme.test',
} as const;

const WORKSPACES: readonly SettingsApiWorkspaceSeed[] = [
  { workspaceId: 'ws_member', alias: 'member', name: 'Member team', role: 'member' },
  { workspaceId: 'ws_admin', alias: 'admin', name: 'Admin team', role: 'admin' },
  {
    workspaceId: 'ws_owner',
    alias: 'owner',
    name: 'Owner team',
    role: 'admin,owner',
    members: [OWNER, OTHER_OWNER],
  },
  {
    workspaceId: 'ws_personal',
    alias: 'personal',
    name: 'Personal workspace',
    kind: 'personal',
    role: 'owner',
  },
  {
    workspaceId: 'ws_only',
    alias: 'only',
    name: 'Only Owner team',
    role: 'owner',
    members: [OWNER],
  },
  {
    workspaceId: 'ws_projects',
    alias: 'projects',
    name: 'Projects team',
    role: 'admin,owner',
    members: [OWNER, OTHER_OWNER],
  },
];

const BRAIN_PERSON = {
  userId: OTHER_OWNER.userId,
  name: OTHER_OWNER.name,
  email: OTHER_OWNER.email,
  workspaceIds: ['ws_owner'],
} as const;

const BRAINS: readonly SettingsApiBrainSeed[] = [
  {
    brainId: 'b0000019-0000-4000-8000-000000000000',
    workspaceId: 'ws_projects',
    name: 'Handbook',
    alias: 'handbook',
    role: 'owner',
  },
  {
    brainId: 'b000001c-0000-4000-8000-000000000000',
    workspaceId: 'ws_projects',
    name: 'Notes',
    alias: 'notes',
    role: 'owner',
  },
  {
    brainId: 'b0000021-0000-4000-8000-000000000000',
    workspaceId: 'ws_owner',
    name: 'Shared plans',
    alias: 'shared-plans',
    role: 'owner',
    people: [{ ...BRAIN_PERSON, role: 'owner' }],
  },
];

function mountWorkspaces(workspaces = WORKSPACES) {
  const left = vi.fn();
  const harness = mountSettingsSection(
    ({ host }) => (
      <AccountWorkspacesSection
        host={host}
        scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.userId }}
        left={left}
      />
    ),
    { workspaces, brains: BRAINS },
  );
  return { ...harness, left };
}

function leaveRequests(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'workspaces.leave');
}

function row(name: string) {
  return within(screen.getByRole('group', { name }));
}

describe('account Workspaces', () => {
  test('an account with no workspaces says so', async () => {
    mountWorkspaces([]);
    expect(await screen.findByText('No workspaces')).toBeVisible();
  });

  test("shows a workspace's description under its name to a member, and none for a workspace without one", async () => {
    mountWorkspaces([
      {
        workspaceId: 'ws_member',
        alias: 'member',
        name: 'Member team',
        role: 'member',
        description: 'Product, design and engineering notes',
      },
      { workspaceId: 'ws_other', alias: 'other', name: 'Other team', role: 'member' },
    ]);
    const described = await screen.findByRole('group', { name: 'Member team' });
    expect(within(described).getByText('Product, design and engineering notes')).toBeVisible();
    expect(described).toHaveAccessibleDescription('Product, design and engineering notes');
    expect(screen.getByRole('group', { name: 'Other team' })).not.toHaveAccessibleDescription();
  });

  test('shows the role or Personal and no Leave for Personal workspaces', async () => {
    const { settled } = mountWorkspaces();
    await screen.findByText('Owner team');
    await settled();
    expect(row('Member team').getByText('Member')).toBeVisible();
    expect(row('Admin team').getByText('Admin')).toBeVisible();
    expect(row('Owner team').getByText('Owner')).toBeVisible();
    expect(row('Personal workspace').getByText('Personal')).toBeVisible();
    for (const name of ['Member team', 'Admin team', 'Owner team'])
      expect(row(name).getByRole('button', { name: `Leave ${name}` })).toHaveAttribute(
        'aria-disabled',
        'false',
      );
    expect(row('Personal workspace').queryByRole('button')).toBeNull();
  });

  test.each([
    {
      state: 'the only Owner of the workspace',
      workspace: 'Only Owner team',
      reason: 'Make someone else an Owner first.',
      tabs: 4,
    },
  ])(
    'dims Leave for $state and gives the reason to keyboard, pointer and screen-reader users',
    async ({ workspace, reason, tabs }) => {
      const { user, fake, settled } = mountWorkspaces();
      const button = await screen.findByRole('button', { name: `Leave ${workspace}` });
      await settled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(reason);
      for (let step = 0; step < tabs; step += 1) await user.tab();
      expect(button).toHaveFocus();
      expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
      await act(async () => {
        await user.keyboard('{Enter} ');
        await user.click(button, { force: true });
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(leaveRequests(fake)).toHaveLength(0);
      await user.unhover(button);
      await user.hover(button);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
    },
  );

  test('chooses new Owners from the account Workspaces page before leaving', async () => {
    const { user, fake, left } = mountWorkspaces();
    await user.click(await screen.findByRole('button', { name: 'Leave Projects team' }));
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Projects team yet" });
    for (const brain of ['Handbook', 'Notes']) {
      await user.type(
        within(dialog).getByRole('combobox', { name: `Choose an Owner for ${brain}` }),
        'Other',
      );
      await user.click(await screen.findByRole('option', { name: /^Other Owner/ }));
    }
    expect(leaveRequests(fake)).toHaveLength(0);
    expect(
      fake.requests.filter((request) => request.operation === 'brains.members.add'),
    ).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Leave Projects team' }));
    expect(await screen.findByText(exactTextContent('You left Projects team'))).toBeVisible();
    expect(left).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'ws_projects' }),
      expect.not.arrayContaining([expect.objectContaining({ id: 'ws_projects' })]),
    );
  });

  test('confirms leaving and removes the row', async () => {
    const { user, fake, left } = mountWorkspaces();
    await user.click(
      within(await screen.findByRole('group', { name: 'Member team' })).getByRole('button', {
        name: 'Leave Member team',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Member team?' });
    expect(
      within(dialog).getByText("You'll lose access to everything in this workspace."),
    ).toBeVisible();
    expect(leaveRequests(fake)).toHaveLength(0);
    const held = fake.hold('workspaces.leave');
    await user.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));
    expect(await within(dialog).findByRole('button', { name: 'Leaving' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    held.release();
    await vi.waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Member team', hidden: true })).toBeNull(),
    );
    expect(leaveRequests(fake)[0]?.params).toMatchObject({ workspaceId: 'ws_member' });
    expect(await screen.findByText(exactTextContent('You left Member team'))).toBeVisible();
    expect(left).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'ws_member' }),
      expect.not.arrayContaining([expect.objectContaining({ id: 'ws_member' })]),
    );
  });

  test('a leave whose answer is lost after it applied says you left and removes the row', async () => {
    const { user, fake, left } = mountWorkspaces();
    await user.click(
      within(await screen.findByRole('group', { name: 'Member team' })).getByRole('button', {
        name: 'Leave Member team',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Member team?' });
    fake.failNext('workspaces.leave', { answer: 'none', applied: true });

    await user.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));

    expect(await screen.findByText(exactTextContent('You left Member team'))).toBeVisible();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('group', { name: 'Member team', hidden: true })).toBeNull();
    expect(leaveRequests(fake)).toHaveLength(1);
    expect(left).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'ws_member' }),
      expect.not.arrayContaining([expect.objectContaining({ id: 'ws_member' })]),
    );
  });

  test('a leave answered 503 under a code this build does not know, after it applied, says you left', async () => {
    const { user, fake } = mountWorkspaces();
    await user.click(
      within(await screen.findByRole('group', { name: 'Member team' })).getByRole('button', {
        name: 'Leave Member team',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Member team?' });
    fake.failNext('workspaces.leave', {
      status: 503,
      code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
      uncheckedData: undefined,
      applied: true,
    });

    await user.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));

    expect(await screen.findByText(exactTextContent('You left Member team'))).toBeVisible();
    expect(leaveRequests(fake)).toHaveLength(1);
  });

  test('a leave whose answer is lost stays uncertain when the workspace list cannot be read back', async () => {
    const { user, fake, left } = mountWorkspaces();
    await user.click(await screen.findByRole('button', { name: 'Leave Member team' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Member team?' });
    fake.failNext('workspaces.leave', { answer: 'none', applied: true });
    fake.failNext('workspaces.list', { status: 503 });
    const listReads = () =>
      fake.requests.filter((request) => request.operation === 'workspaces.list').length;
    const before = listReads();

    await user.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "It isn't clear whether you left this workspace. Reload the page to check.",
    );
    expect(listReads()).toBeGreaterThan(before);
    expect(
      within(dialog).getByText(
        exactTextContent(
          "It isn't clear whether you left this workspace. Reload the page to check.",
        ),
      ),
    ).toBeVisible();
    expect(screen.queryByText(exactTextContent('You left Member team'))).toBeNull();
    expect(left).not.toHaveBeenCalled();
  });

  test('an unanswered guest leave stays uncertain and keeps the guest workspace, since the workspace list never holds it', async () => {
    const guest = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };
    const left = vi.fn();
    const { user, fake } = mountSettingsSection(
      ({ host }) => (
        <AccountWorkspacesSection
          host={host}
          scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.userId }}
          left={left}
        />
      ),
      {
        workspaces: WORKSPACES,
        brains: BRAINS,
        sharedFilePages: [
          [
            {
              id: '00000000-0000-4000-8000-000000000007',
              brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
              title: 'Roadmap',
              sharedBy: {
                userId: 'user-sharer',
                name: 'lead@review.test',
                image: null,
                email: 'sharer@example.test',
              },
              etag: '"grant_1"',
              sharedAt: '2026-11-03T14:29:52.642Z',
              createdAt: '2026-11-03T14:29:52.642Z',
              workspace: guest,
              url: 'https://example.com/review-crew/handbook#/Roadmap',
            },
          ],
        ],
      },
    );
    await user.click(await screen.findByRole('button', { name: 'Leave Review Crew' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Review Crew?' });
    const sharedFileReads = () =>
      fake.requests.filter((request) => request.operation === 'me.sharedDocuments.list').length;
    const before = sharedFileReads();
    fake.failNext('workspaces.leave', { answer: 'none', applied: false });

    await user.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "It isn't clear whether you left this workspace. Reload the page to check.",
    );
    expect(
      within(dialog).getByText(
        exactTextContent(
          "It isn't clear whether you left this workspace. Reload the page to check.",
        ),
      ),
    ).toBeVisible();
    expect(
      fake.requests
        .filter((request) => request.operation === 'workspaces.leave')
        .map((request) => request.params.workspaceId),
    ).toEqual([guest.workspaceId]);
    expect(screen.queryByText(exactTextContent('You left Review Crew'))).toBeNull();
    expect(left).not.toHaveBeenCalled();
    expect(sharedFileReads()).toBe(before);
    expect(screen.getByRole('button', { name: 'Leave Review Crew', hidden: true })).toBeTruthy();
  });

  test.each(['workspace', 'brain'] as const)(
    'refreshes a changed %s ownership refusal into its remedy',
    async (kind) => {
      const { user, fake } = mountWorkspaces();
      await user.click(await screen.findByRole('button', { name: 'Leave Owner team' }));
      const confirm = await screen.findByRole('alertdialog', { name: 'Leave Owner team?' });
      if (kind === 'workspace') fake.members.set('ws_owner', [OWNER]);
      else {
        const brain = fake.brains.get('b0000021-0000-4000-8000-000000000000');
        if (brain === undefined) throw new Error('prj_shared is not seeded');
        brain.people = [];
      }
      await user.click(within(confirm).getByRole('button', { name: 'Leave', exact: true }));
      const remedy = await screen.findByRole('dialog', { name: "You can't leave Owner team yet" });
      expect(leaveRequests(fake)).toHaveLength(1);
      if (kind === 'workspace') {
        expect(remedy).toHaveAccessibleDescription(
          "You're the only Owner of Owner team. Make someone else an Owner first, then leave.",
        );
        await user.click(within(remedy).getByRole('button', { name: 'Got it' }));
        expect(row('Owner team').getByRole('button', { name: 'Leave Owner team' })).toHaveAttribute(
          'aria-disabled',
          'true',
        );
      } else {
        expect(
          within(remedy).getByRole('combobox', { name: 'Choose an Owner for Shared plans' }),
        ).toBeVisible();
        expect(within(remedy).getByRole('button', { name: 'Leave Owner team' })).toBeDisabled();
      }
    },
  );

  test.each([
    {
      refusal: 'another change is in progress',
      change: (fake: SettingsApiFake) =>
        fake.failNext('workspaces.leave', {
          status: 409,
          data: { reason: 'busy', retryable: true },
        }),
      message: "Couldn't leave Owner team. Try again.",
      reason: null,
    },
    {
      refusal: 'a brain it changes has a refused access update',
      change: (fake: SettingsApiFake) =>
        fake.failNext('workspaces.leave', {
          status: 409,
          data: {
            reason: 'brain_access_blocked',
            brainId: 'b0000021-0000-4000-8000-000000000000',
            retryable: false,
          },
        }),
      message:
        "Couldn't leave this workspace: access to one of your brains can't change until we fix a problem with it.",
      reason: null,
    },
    {
      refusal: 'the server stops waiting on a pending change',
      change: (fake: SettingsApiFake) => fake.failNext('workspaces.leave', { status: 503 }),
      message: "Couldn't leave Owner team. Try again.",
      reason: null,
    },
    {
      refusal: 'the answer is lost before the leave applies',
      change: (fake: SettingsApiFake) =>
        fake.failNext('workspaces.leave', { answer: 'none', applied: false }),
      message: "It isn't clear whether you left this workspace. Reload the page to check.",
      reason: null,
    },
    {
      refusal: 'your access changed before the leave arrived',
      change: (fake: SettingsApiFake) => fake.failNext('workspaces.leave', { status: 403 }),
      message: "Couldn't leave this workspace. Your access has changed.",
      reason: null,
    },
  ])('keeps the dialog open and explains when $refusal', async ({ change, message, reason }) => {
    const { user, fake } = mountWorkspaces();
    await user.click(await screen.findByRole('button', { name: 'Leave Owner team' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Owner team?' });
    change(fake);
    await user.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    expect(leaveRequests(fake)).toHaveLength(1);
    expect(screen.getByRole('group', { name: 'Owner team', hidden: true })).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    if (reason === null) return;
    await vi.waitFor(() => {
      const button = row('Owner team').getByRole('button', { name: 'Leave Owner team' });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(reason);
    });
  });
});
