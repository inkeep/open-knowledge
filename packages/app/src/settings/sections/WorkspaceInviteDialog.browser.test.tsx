import { screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import {
  ListedWorkspace,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { pasteText } from '@/test-utils/chip-fields.test-helper';
import {
  WorkspaceMemberDirectorySection,
  WorkspaceMembersSection,
} from './WorkspaceMembersSection';

const WORKSPACE_ID = 'ws_acme';

const OWNER_VIEW: SettingsApiWorkspaceSeed = {
  workspaceId: WORKSPACE_ID,
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  members: [
    {
      userId: SETTINGS_API_ACCOUNT.id,
      name: SETTINGS_API_ACCOUNT.name,
      email: SETTINGS_API_ACCOUNT.email,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_priya',
      name: 'Priya Rao',
      email: 'priya@example.com',
      role: 'member',
      status: 'active',
      removedAt: null,
    },
  ],
  invitations: [],
};

const MEMBER_VIEW: SettingsApiWorkspaceSeed = {
  ...OWNER_VIEW,
  role: 'member',
  companyDomains: ['example.com'],
  members: (OWNER_VIEW.members ?? []).map((person) =>
    person.userId === SETTINGS_API_ACCOUNT.id ? { ...person, role: 'member' } : person,
  ),
};

function person(userId: string, name: string, role: 'owner' | 'editor' | 'viewer') {
  return {
    userId,
    name,
    email: `${userId}@example.com`,
    role,
    workspaceIds: [WORKSPACE_ID],
  } as const;
}

function brain(
  brainId: string,
  name: string,
  overrides: Partial<SettingsApiBrainSeed> = {},
): SettingsApiBrainSeed {
  return {
    brainId,
    workspaceId: WORKSPACE_ID,
    name,
    alias: name.toLowerCase().replaceAll(' ', '-'),
    audience: 'restricted',
    role: 'owner',
    people: [],
    ...overrides,
  };
}

const LAUNCH_PLAN = brain('0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b71', 'Launch Plan', {
  people: [person('ana', 'Ana', 'editor'), person('bo', 'Bo', 'viewer')],
});
const SALES_PLAYBOOK = brain('0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b72', 'Sales Playbook', {
  role: 'editor',
});
const READ_ONLY_NOTES = brain('0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b73', 'Board Notes', {
  role: 'viewer',
});
const HANDBOOK = brain('0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b74', 'Handbook', {
  audience: 'team',
});
const ONBOARDING = brain('0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b75', 'Onboarding', {
  audience: 'team',
});

const BRAINS = [LAUNCH_PLAN, SALES_PLAYBOOK, READ_ONLY_NOTES, HANDBOOK];

function pendingInvitation(
  invitationId: string,
  email: string,
  brains: readonly { readonly brainId: string; readonly role: 'viewer' | 'editor' }[] = [],
): NonNullable<SettingsApiWorkspaceSeed['invitations']>[number] {
  return {
    kind: 'workspace',
    id: invitationId,
    email,
    role: 'member',
    status: 'pending',
    createdAt: '2026-11-20T12:00:00.000Z',
    expiresAt: '2099-12-20T12:00:00.000Z',
    brains: [...brains],
  };
}

function mountManaged(
  workspace: SettingsApiWorkspaceSeed = OWNER_VIEW,
  brains: readonly SettingsApiBrainSeed[] = BRAINS,
) {
  return mountSettingsSection(
    ({ host }) => (
      <ListedWorkspace host={host} accountId={SETTINGS_API_ACCOUNT.id} workspaceId={WORKSPACE_ID}>
        {(entry) => (
          <WorkspaceMembersSection
            host={host}
            scope={{
              layer: 'workspace',
              accountId: SETTINGS_API_ACCOUNT.id,
              workspaceId: WORKSPACE_ID,
            }}
            entry={entry}
            location={workspace.name}
            companyDomain={null}
            open={() => undefined}
            left={() => undefined}
            unavailable={({ retry }) => (
              <div role="alert">
                unavailable
                <Button onClick={retry}>Retry</Button>
              </div>
            )}
          />
        )}
      </ListedWorkspace>
    ),
    { workspaces: [workspace], brains },
  );
}

function mountDirectory(
  workspace: SettingsApiWorkspaceSeed = MEMBER_VIEW,
  brains: readonly SettingsApiBrainSeed[] = BRAINS,
) {
  return mountSettingsSection(
    ({ host }) => (
      <ListedWorkspace host={host} accountId={SETTINGS_API_ACCOUNT.id} workspaceId={WORKSPACE_ID}>
        {(entry) => (
          <WorkspaceMemberDirectorySection
            host={host}
            scope={{
              layer: 'workspace',
              accountId: SETTINGS_API_ACCOUNT.id,
              workspaceId: WORKSPACE_ID,
            }}
            entry={entry}
            left={() => undefined}
            unavailable={() => <div role="alert">unavailable</div>}
          />
        )}
      </ListedWorkspace>
    ),
    { workspaces: [workspace], brains },
  );
}

type Harness = ReturnType<typeof mountManaged>;

async function openInvite(h: Harness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
  return screen.findByRole('dialog', { name: 'Invite people to Acme' });
}

function emailField(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('textbox', { name: 'Add people by email' });
}

async function addPeople(h: Harness, dialog: HTMLElement, text: string): Promise<void> {
  await h.user.type(emailField(dialog), `${text}{Enter}`);
}

function inviteeRow(dialog: HTMLElement, email: string): HTMLElement {
  const list = within(dialog).getByRole('list', { name: 'People to invite' });
  const row = within(list)
    .getAllByRole('listitem')
    .find((item) => item.textContent?.includes(email));
  if (row === undefined) throw new Error(`no row for ${email}`);
  return row;
}

function inviteeRows(dialog: HTMLElement): string[] {
  const list = within(dialog).queryByRole('list', { name: 'People to invite' });
  return list === null
    ? []
    : within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent ?? '');
}

async function openBrains(h: Harness, dialog: HTMLElement, email: string): Promise<HTMLElement> {
  const row = inviteeRow(dialog, email);
  await h.user.click(within(row).getByRole('button', { name: /Add to brains|Added to/ }));
  return screen.findByRole('dialog', { name: `Brains for ${email}` });
}

async function pickAccess(
  h: Harness,
  picker: HTMLElement,
  brainName: string,
  access: 'No access' | 'Viewer' | 'Editor',
): Promise<void> {
  await h.user.click(within(picker).getByRole('combobox', { name: `Access to ${brainName}` }));
  await h.user.click(await screen.findByRole('option', { name: access }));
}

function created(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'workspaces.invitations.create')
    .map((request) => request.body);
}

describe('Invite people to a workspace: Owners and Admins', () => {
  test('each invitation carries the workspace role and brain access chosen on its row', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);

    await addPeople(h, dialog, 'dana@northwind.test');
    pasteText(emailField(dialog), 'lee@harbor.test, sam.ortiz@northwind.test');
    await vi.waitFor(() => expect(inviteeRows(dialog)).toHaveLength(3));
    expect(within(dialog).getByText('3 people')).toBeVisible();

    const lee = inviteeRow(dialog, 'lee@harbor.test');
    await h.user.click(
      within(lee).getByRole('combobox', { name: 'Workspace role for lee@harbor.test' }),
    );
    await h.user.click(await screen.findByRole('option', { name: 'Admin' }));

    const picker = await openBrains(h, dialog, 'dana@northwind.test');
    await pickAccess(h, picker, 'Launch Plan', 'Editor');
    await pickAccess(h, picker, 'Sales Playbook', 'Viewer');
    await h.user.click(within(picker).getByRole('button', { name: 'Done' }));
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /^Brains for/ })).toBeNull(),
    );
    expect(
      within(inviteeRow(dialog, 'dana@northwind.test')).getByRole('button', {
        name: 'Added to 2 brains',
      }),
    ).toBeVisible();

    await h.user.click(within(dialog).getByRole('button', { name: 'Send 3 invites' }));

    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    expect(created(h.fake)).toEqual([
      expect.objectContaining({
        email: 'dana@northwind.test',
        role: 'member',
        brains: [
          { brainId: LAUNCH_PLAN.brainId, role: 'editor' },
          { brainId: SALES_PLAYBOOK.brainId, role: 'viewer' },
        ],
      }),
      expect.objectContaining({ email: 'lee@harbor.test', role: 'admin', brains: [] }),
      expect.objectContaining({
        email: 'sam.ortiz@northwind.test',
        role: 'member',
        brains: [],
      }),
    ]);
    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual(
        expect.objectContaining({ type: 'success', title: 'Invites sent to 3 people' }),
      ),
    );
  });

  test('an address that is not an email or belongs to a member is listed with why, and is not counted', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);

    await addPeople(h, dialog, 'priya@northwind');
    await addPeople(h, dialog, 'Priya@example.com');
    await addPeople(h, dialog, 'dana@northwind.test');

    expect(
      within(inviteeRow(dialog, 'priya@northwind')).getByText('Not a valid email address'),
    ).toBeVisible();
    const member = inviteeRow(dialog, 'priya@example.com');
    expect(within(member).getByText('Priya Rao')).toBeVisible();
    await expect
      .element(page.elementLocator(member).getByText('Already in Acme', { exact: true }))
      .toBeVisible();
    expect(within(member).queryByRole('combobox')).toBeNull();
    expect(within(dialog).getByText('3 people')).toBeVisible();

    await h.user.click(within(member).getByRole('button', { name: 'Remove Priya Rao' }));
    expect(inviteeRows(dialog)).toHaveLength(2);
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    await vi.waitFor(() => expect(created(h.fake)).toHaveLength(1));
    expect(created(h.fake)[0]).toMatchObject({ email: 'dana@northwind.test' });
    expect(
      await screen.findByRole('heading', { name: 'Invite sent to dana@northwind.test' }),
    ).toBeTruthy();
  });

  test('the brain picker offers only brains you can share, with their people, and lists brains open to everyone in their own section, named like the others', async () => {
    const h = mountManaged(OWNER_VIEW, [...BRAINS, ONBOARDING]);
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const picker = await openBrains(h, dialog, 'dana@northwind.test');

    const choices = within(picker).getByRole('group', { name: 'Pick a role to add them' });
    await vi.waitFor(() => {
      expect(within(choices).getByText('3 people')).toBeVisible();
    });
    expect(
      within(choices)
        .getAllByRole('combobox')
        .map((select) => select.getAttribute('aria-label')),
    ).toEqual(['Access to Launch Plan', 'Access to Sales Playbook']);
    expect(within(choices).queryByText('Board Notes')).toBeNull();
    const open = within(picker).getByRole('group', { name: 'Open to everyone in Acme' });
    expect(within(open).getByText('Handbook')).toBeVisible();
    expect(within(open).getByText('Onboarding')).toBeVisible();
    expect(within(open).getAllByText("They'll have access when they join")).toHaveLength(2);
    expect(within(open).queryByRole('combobox')).toBeNull();
    const colorOf = (element: HTMLElement) => getComputedStyle(element).color;
    expect(colorOf(within(open).getByText('Handbook'))).toBe(
      colorOf(within(choices).getByText('Launch Plan')),
    );
    expect(colorOf(within(open).getAllByText("They'll have access when they join")[0])).toBe(
      colorOf(within(choices).getByText('3 people')),
    );

    await h.user.type(within(picker).getByRole('searchbox', { name: 'Search brains' }), 'sales');
    expect(within(choices).getAllByRole('combobox')).toHaveLength(1);
    expect(within(choices).getByText('Sales Playbook')).toBeVisible();
  });

  test('the brain picker stays beside its row when the first brain is added', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const picker = await openBrains(h, dialog, 'dana@northwind.test');
    await pickAccess(h, picker, 'Launch Plan', 'Editor');

    const trigger = within(inviteeRow(dialog, 'dana@northwind.test')).getByRole('button', {
      name: 'Added to 1 brain',
    });
    expect(screen.getByRole('dialog', { name: 'Brains for dana@northwind.test' })).toBe(picker);
    await vi.waitFor(() => {
      const popup = picker.getBoundingClientRect();
      const row = trigger.getBoundingClientRect();
      expect(
        Math.min(Math.abs(popup.top - row.bottom), Math.abs(popup.bottom - row.top)),
      ).toBeLessThan(12);
    });
  });

  test('the brains a person is added to are named with their roles on hover', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const picker = await openBrains(h, dialog, 'dana@northwind.test');
    await pickAccess(h, picker, 'Launch Plan', 'Editor');
    expect(within(picker).getByText('Added to 1 brain')).toBeVisible();
    await h.user.click(within(picker).getByRole('button', { name: 'Done' }));

    await h.user.hover(
      within(inviteeRow(dialog, 'dana@northwind.test')).getByRole('button', {
        name: 'Added to 1 brain',
      }),
    );
    expect((await screen.findByRole('tooltip')).textContent).toBe('Launch Plan · Editor');
  });

  test('the note about brains open to everyone names the brain when there is one', async () => {
    const one = mountManaged();
    const dialog = await openInvite(one);
    expect((await within(dialog).findByText(/Everyone you invite also gets/)).textContent).toBe(
      'Everyone you invite also gets Handbook, which everyone in Acme can open.',
    );
  });

  test('several brains open to everyone are counted in the note and named on hover', async () => {
    const h = mountManaged(OWNER_VIEW, [...BRAINS, ONBOARDING]);
    const dialog = await openInvite(h);
    expect((await within(dialog).findByText(/Everyone you invite also gets/)).textContent).toBe(
      'Everyone you invite also gets the 2 brains everyone in Acme can open.',
    );
    await h.user.hover(within(dialog).getByRole('button', { name: '2 brains' }));
    expect((await screen.findByRole('dialog', { name: '2 brains' })).textContent).toBe(
      'HandbookOnboarding',
    );
  });

  test('the brains open to everyone are named on press too, for touch', async () => {
    const h = mountManaged(OWNER_VIEW, [...BRAINS, ONBOARDING]);
    const dialog = await openInvite(h);
    await within(dialog).findByText(/Everyone you invite also gets/);
    await h.user.click(within(dialog).getByRole('button', { name: '2 brains' }));
    expect((await screen.findByRole('dialog', { name: '2 brains' })).textContent).toBe(
      'HandbookOnboarding',
    );
  });

  test('one refused invitation keeps its row with the reason, while the others are sent', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    await addPeople(h, dialog, 'lee@harbor.test');
    h.fake.failNext('workspaces.invitations.create', {
      status: 409,
      data: {
        reason: 'invitation_limit',
        retryable: true,
        limit: 'email',
        maximum: 10,
        retryAt: '2026-11-02T12:00:00.000Z',
      },
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Send 2 invites' }));

    await vi.waitFor(() => expect(inviteeRows(dialog)).toHaveLength(1));
    const left = inviteeRow(dialog, 'dana@northwind.test');
    expect(left.textContent).toContain('this address reached its limit of 10 invitations');
    expect(created(h.fake).map((body) => (body as { email: string }).email)).toEqual([
      'dana@northwind.test',
      'lee@harbor.test',
    ]);
    expect(
      await screen.findByRole('heading', { name: 'Invite sent to lee@harbor.test' }),
    ).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Send 1 invite' })).toBeEnabled();
  });

  test('an address longer than an email can be is listed as not valid', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    const long = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.test`;
    pasteText(emailField(dialog), `${long}, dana@northwind.test`);
    await vi.waitFor(() => expect(inviteeRows(dialog)).toHaveLength(2));
    expect(within(inviteeRow(dialog, long)).getByText('Not a valid email address')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Send 1 invite' })).toBeEnabled();
  });

  test('an address already invited says Resend is in Members only when you could resend it', async () => {
    const h = mountManaged({
      ...OWNER_VIEW,
      invitations: [
        pendingInvitation('inv_lee', 'lee@harbor.test'),
        pendingInvitation('inv_kim', 'kim@harbor.test', [
          { brainId: READ_ONLY_NOTES.brainId, role: 'viewer' },
        ]),
      ],
    });
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'lee@harbor.test');
    await addPeople(h, dialog, 'kim@harbor.test');
    await vi.waitFor(() =>
      expect(inviteeRow(dialog, 'kim@harbor.test').textContent).toContain('Already invited.'),
    );
    expect(inviteeRow(dialog, 'kim@harbor.test').textContent).not.toContain('resend');
    expect(
      within(inviteeRow(dialog, 'lee@harbor.test')).getByText(
        'Already invited. You can resend it from Members.',
      ),
    ).toBeVisible();
  });

  test('a person is not offered brains when there are none to add them to', async () => {
    const h = mountManaged(OWNER_VIEW, [READ_ONLY_NOTES]);
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    await vi.waitFor(() =>
      expect(h.fake.requests.some((r) => r.operation === 'brains.list')).toBe(true),
    );
    await vi.waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Send 1 invite' })).toBeEnabled(),
    );
    const row = inviteeRow(dialog, 'dana@northwind.test');
    await vi.waitFor(() =>
      expect(within(row).queryByRole('button', { name: /Add to brains|Added to/ })).toBeNull(),
    );
    expect(within(row).getByRole('button', { name: 'Remove dana@northwind.test' })).toBeVisible();
  });

  test('when the brains cannot be read the picker says so and reads them again, instead of saying there are none', async () => {
    const h = mountManaged();
    const stop = h.fake.failEvery('brains.list', { status: 500 });
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const picker = await openBrains(h, dialog, 'dana@northwind.test');
    const failure = await within(picker).findByRole('alert');
    expect(failure.textContent).toContain("Couldn't load the brains.");
    expect(within(picker).queryByText('There are no brains you can add people to.')).toBeNull();
    stop();
    await h.user.click(within(failure).getByRole('button', { name: 'Try again' }));
    expect(
      await within(picker).findByRole('combobox', { name: 'Access to Launch Plan' }),
    ).toBeVisible();
  });

  test('a brain that stops being yours to share while the dialog is open is not sent', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const picker = await openBrains(h, dialog, 'dana@northwind.test');
    await pickAccess(h, picker, 'Launch Plan', 'Editor');
    await pickAccess(h, picker, 'Sales Playbook', 'Viewer');
    await h.user.click(within(picker).getByRole('button', { name: 'Done' }));
    h.fake.setBrainRole(SALES_PLAYBOOK.brainId, 'viewer');
    await h.queries.invalidateQueries();
    await vi.waitFor(() =>
      expect(
        within(inviteeRow(dialog, 'dana@northwind.test')).getByRole('button', {
          name: 'Added to 1 brain',
        }),
      ).toBeVisible(),
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(created(h.fake)).toEqual([
        expect.objectContaining({ brains: [{ brainId: LAUNCH_PLAN.brainId, role: 'editor' }] }),
      ]),
    );
  });

  test('a brain the server says you cannot share keeps the row with the reason, leaves the dialog open and reads the brains again', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const picker = await openBrains(h, dialog, 'dana@northwind.test');
    await pickAccess(h, picker, 'Launch Plan', 'Editor');
    await h.user.click(within(picker).getByRole('button', { name: 'Done' }));
    const brainReads = () => h.fake.requests.filter((r) => r.operation === 'brains.list').length;
    const readBefore = brainReads();
    h.fake.failNext('workspaces.invitations.create', {
      status: 403,
      code: 'INSUFFICIENT_ROLE',
      data: { permission: 'can_share', reasons: ['insufficient_role'] },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(inviteeRow(dialog, 'dana@northwind.test').textContent).toContain(
        "Not sent: you can't share one of the selected brains.",
      ),
    );
    expect(screen.getByRole('dialog', { name: 'Invite people to Acme' })).toBe(dialog);
    await vi.waitFor(() => expect(brainReads()).toBeGreaterThan(readBefore));
  });

  test('the Add to brains control is described by the address it is for', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const trigger = await within(inviteeRow(dialog, 'dana@northwind.test')).findByRole('button', {
      name: 'Add to brains',
    });
    expect(trigger).toHaveAccessibleDescription('dana@northwind.test');
  });

  test('removing a person moves focus to the next person, and removing the last one returns it to the field', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    await addPeople(h, dialog, 'lee@harbor.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove dana@northwind.test' }));
    expect(within(dialog).getByRole('button', { name: 'Remove lee@harbor.test' })).toHaveFocus();
    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(inviteeRows(dialog)).toEqual([]));
    expect(emailField(dialog)).toHaveFocus();
  });

  test('while invitations are sending, the dialog cannot be closed or sent again', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    const waiting = h.fake.hold('workspaces.invitations.create');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await waiting.reached;
    expect(within(dialog).getByRole('button', { name: 'Sending' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Invite people to Acme' })).toBe(dialog);
    waiting.release();
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    expect(created(h.fake)).toHaveLength(1);
  });

  test('an unfamiliar invitation without a link reports failed delivery without resending', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    h.fake.replaceEveryAnswer('workspaces.invitations.create', {
      kind: 'group',
      id: 'inv_dana',
      emailDelivery: 'failed',
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          title: "Invitation created, but the email didn't send.",
        }),
      ),
    );
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(created(h.fake)).toHaveLength(1);
  });

  test('an invitation whose answer was lost says how to find out whether it went', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    h.fake.failNext('workspaces.invitations.create', { answer: 'none', applied: false });
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    expect(
      await within(inviteeRow(dialog, 'dana@northwind.test')).findByText(
        "It isn't clear whether the invite to dana@northwind.test was sent. Send it again: if it went through, it shows as already invited.",
      ),
    ).toBeVisible();
  });

  test('a refusal that ends the invite right stops the batch and closes the dialog', async () => {
    const h = mountManaged();
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'dana@northwind.test');
    await addPeople(h, dialog, 'lee@harbor.test');
    h.fake.failNext('workspaces.invitations.create', { status: 403 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 2 invites' }));
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    expect(created(h.fake)).toHaveLength(1);
    expect(
      await screen.findByText('Not sent: you cannot invite people to this workspace.'),
    ).toBeTruthy();
  });

  test.each([
    {
      when: 'during a trial',
      trial: { status: 'active', endsAt: '2099-01-01T12:00:00.000Z' },
      billingStatus: 'trialing',
      notice: /^Each person who accepts adds a seat, free until .+\.$/,
      explanation:
        'A seat is added when someone accepts an invite or joins with an approved email domain. After the trial, each added seat is charged when the person joins, prorated to the end of the billing period.',
    },
    {
      when: 'after the trial ended',
      trial: { status: 'active', endsAt: '2020-01-01T12:00:00.000Z' },
      billingStatus: 'active',
      notice: /^Each person who accepts adds a paid seat\.$/,
      explanation:
        'A seat is added when someone accepts an invite or joins with an approved email domain, and charged when they join for the rest of the billing period, prorated.',
    },
  ])(
    'the seat sentence $when, and how seats are billed for any billing period',
    async ({ trial, billingStatus, notice, explanation }) => {
      const h = mountManaged({
        ...OWNER_VIEW,
        plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial },
        billing: { status: billingStatus, cancelAt: null },
      });
      const dialog = await openInvite(h);
      expect(within(dialog).getByTestId('invite-seat-notice').textContent).toMatch(notice);
      await h.user.click(within(dialog).getByRole('button', { name: 'How seats are billed' }));
      expect(await screen.findByText(explanation)).toBeVisible();
    },
  );
});

describe("Resend on Members' invitation rows", () => {
  test('is offered only for invitations whose brains you can all share', async () => {
    const h = mountManaged({
      ...OWNER_VIEW,
      invitations: [
        pendingInvitation('inv_lee', 'lee@harbor.test'),
        pendingInvitation('inv_kim', 'kim@harbor.test', [
          { brainId: READ_ONLY_NOTES.brainId, role: 'viewer' },
        ]),
        pendingInvitation('inv_bo', 'bo@harbor.test', [
          { brainId: LAUNCH_PLAN.brainId, role: 'editor' },
        ]),
      ],
    });
    const openMenu = async (email: string) => {
      await h.user.click(await screen.findByRole('button', { name: `More actions for ${email}` }));
      return screen.findByRole('menu');
    };
    const closeMenu = async () => {
      await h.user.keyboard('{Escape}');
      await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    };
    const menuItems = async (email: string) => {
      const menu = await openMenu(email);
      const items = within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent);
      await closeMenu();
      return items;
    };
    const bo = await openMenu('bo@harbor.test');
    await within(bo).findByRole('menuitem', { name: 'Resend invite' });
    await closeMenu();
    expect(await menuItems('lee@harbor.test')).toEqual([
      'Copy link',
      'Resend invite',
      'Cancel invitation',
    ]);
    expect(await menuItems('kim@harbor.test')).toEqual(['Copy link', 'Cancel invitation']);
  });
});

describe('Invite people to a workspace: Members under company access', () => {
  test('a Member invites only addresses at their own domain, as Members, with the brains they can share', async () => {
    const h = mountDirectory();
    const dialog = await openInvite(h);
    expect(dialog).toHaveAccessibleDescription(
      'You can invite colleagues with an @example.com email address. They join as members.',
    );

    await addPeople(h, dialog, 'dana@northwind.test');
    await addPeople(h, dialog, 'kim@example.com');
    expect(
      within(inviteeRow(dialog, 'dana@northwind.test')).getByText(
        'You can invite only people with an @example.com email address.',
      ),
    ).toBeVisible();
    expect(within(dialog).queryByRole('combobox', { name: /Workspace role for/ })).toBeNull();

    const picker = await openBrains(h, dialog, 'kim@example.com');
    await pickAccess(h, picker, 'Launch Plan', 'Viewer');
    await h.user.click(within(picker).getByRole('button', { name: 'Done' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    await vi.waitFor(() =>
      expect(created(h.fake)).toEqual([
        expect.objectContaining({
          email: 'kim@example.com',
          role: 'member',
          brains: [{ brainId: LAUNCH_PLAN.brainId, role: 'viewer' }],
        }),
      ]),
    );
  });

  test('an address someone else already invited is refused without promising a Resend', async () => {
    const h = mountDirectory({
      ...MEMBER_VIEW,
      invitations: [pendingInvitation('inv_kim', 'kim@example.com')],
    });
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'kim@example.com');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(
        within(inviteeRow(dialog, 'kim@example.com')).getByText('Already invited.'),
      ).toBeVisible(),
    );
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();
    expect(created(h.fake)).toHaveLength(1);
  });

  test('an address the Member already invited shows as already invited before sending', async () => {
    const h = mountDirectory();
    const first = await openInvite(h);
    await addPeople(h, first, 'kim@example.com');
    await h.user.click(within(first).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );

    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'kim@example.com');
    await vi.waitFor(() =>
      expect(
        within(inviteeRow(dialog, 'kim@example.com')).getByText('Already invited.'),
      ).toBeVisible(),
    );
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();
  });

  test('while the invitations you sent cannot be read, an address is not counted, and Try again reads them', async () => {
    const h = mountDirectory();
    const stop = h.fake.failEvery('workspaces.invitations.list', { status: 500 });
    const dialog = await openInvite(h);
    await addPeople(h, dialog, 'kim@example.com');
    const failure = await within(dialog).findByRole('alert');
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();

    stop();
    await h.user.click(within(failure).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByRole('button', { name: 'Send 1 invite' })).toBeEnabled();
  });

  test('a Member without company access has no way to invite', async () => {
    mountDirectory({ ...MEMBER_VIEW, companyDomains: [] });
    await screen.findByRole('table', { name: 'Members' });
    expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull();
  });
});
