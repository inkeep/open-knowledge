import { INVITATION_LIFETIME_DAYS } from '@inkeep/openknowledge-core/public-api-values';
import { act, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import { directBrainMembers } from '@/lib/data/brain-member-page.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { pasteText } from '@/test-utils/chip-fields.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { BrainPeopleSection } from './BrainPeopleSection';

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const DOCS_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const PLAYBOOK_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7d';
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: WORKSPACE_ID,
  brainId: DOCS_ID,
  brainPath: DOCS_PATH,
};

function inWorkspace(userId: string, name: string, role: 'owner' | 'editor' | 'viewer' | null) {
  return {
    userId: `user_${userId}_00000000000000000000000000`.slice(0, 34),
    name,
    email: `${userId}@example.com`,
    role,
    workspaceIds: [WORKSPACE_ID],
  } as const;
}

const BEA = inWorkspace('bea', 'Bea', null);
const CY = inWorkspace('cy', 'Cy', null);
const ANA = inWorkspace('ana', 'Ana Silva', 'editor');

const OWNER_OF_ACME: SettingsApiWorkspaceSeed = {
  workspaceId: WORKSPACE_ID,
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
};

const MEMBER_OF_ACME: SettingsApiWorkspaceSeed = {
  ...OWNER_OF_ACME,
  role: 'member',
  canInviteMembers: false,
};

function docs(overrides: Partial<SettingsApiBrainSeed> = {}): SettingsApiBrainSeed {
  return {
    brainId: DOCS_ID,
    workspaceId: WORKSPACE_ID,
    name: 'Docs',
    alias: 'docs',
    audience: 'restricted',
    role: 'owner',
    people: [BEA, CY, ANA],
    ...overrides,
  };
}

const PLAYBOOK: SettingsApiBrainSeed = {
  brainId: PLAYBOOK_ID,
  workspaceId: WORKSPACE_ID,
  name: 'Sales Playbook',
  alias: 'sales-playbook',
  audience: 'restricted',
  role: 'owner',
  people: [],
};

function mountPeople(
  brain: SettingsApiBrainSeed = docs(),
  workspace: SettingsApiWorkspaceSeed = OWNER_OF_ACME,
  others: readonly SettingsApiBrainSeed[] = [],
) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainPeopleSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          lostAccess={() => undefined}
          fileLink={(hash) => <FileAnchor href={`/acme/docs/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Try again</Button>
            </div>
          )}
        />
      ),
    { brainPath: DOCS_PATH, workspaces: [workspace], brains: [brain, ...others] },
  );
}

type Harness = ReturnType<typeof mountPeople>;

const FIELD = 'Add people by name or email';

async function openInvite(h: Harness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Invite people' }));
  const dialog = await screen.findByRole('dialog', { name: 'Invite people to Docs' });
  await within(dialog).findByRole('combobox', { name: FIELD });
  return dialog;
}

function field(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('combobox', { name: FIELD });
}

function row(dialog: HTMLElement, text: string): HTMLElement {
  const found = within(within(dialog).getByRole('list', { name: 'People to invite' }))
    .getAllByRole('listitem')
    .find((item) => item.textContent?.includes(text));
  if (found === undefined) throw new Error(`no row for ${text}`);
  return found;
}

function rows(dialog: HTMLElement): string[] {
  const list = within(dialog).queryByRole('list', { name: 'People to invite' });
  return list === null
    ? []
    : within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent ?? '');
}

async function choose(h: Harness, dialog: HTMLElement, name: string): Promise<void> {
  await h.user.click(field(dialog));
  await h.user.click(await screen.findByRole('option', { name: new RegExp(name) }));
}

async function typeEmail(h: Harness, dialog: HTMLElement, email: string): Promise<void> {
  await h.user.click(field(dialog));
  await h.user.keyboard(email);
}

async function rowRoles(h: Harness, dialog: HTMLElement, name: string): Promise<string[]> {
  await vi.waitFor(() => expect(field(dialog)).toHaveAttribute('aria-expanded', 'false'));
  await vi.waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));
  await h.user.click(within(row(dialog, name)).getByRole('combobox', { name: `Role for ${name}` }));
  await screen.findByRole('option', { name: 'Editor' });
  const roles = screen.getAllByRole('option').map((option) => option.textContent ?? '');
  await h.user.keyboard('{Escape}');
  return roles;
}

function sent(fake: SettingsApiFake, operation: SettingsApiFake['requests'][number]['operation']) {
  return fake.requests
    .filter((request) => request.operation === operation)
    .map((request) => request.body);
}

describe('Invite people to a brain', () => {
  test('the suggestions say they are the people in the workspace, and that anyone else can be invited by email', async () => {
    const h = mountPeople();
    await openInvite(h);
    const people = await screen.findByRole('group', { name: 'People in Acme' });
    expect(
      within(people)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringContaining('Bea'),
      expect.stringContaining('Cy'),
      expect.stringContaining('Ana Silva'),
    ]);
    const footer = await screen.findByText(
      exactTextContent('Not in Acme? Type their email to invite them.'),
    );
    expect(footer).toBeVisible();
    expect(footer.closest('[role="status"]')).not.toBeNull();
  });

  test('the people in the workspace are still offered while an unrelated membership change applies', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, membersChangeUnsettled: true });
    await openInvite(h);
    const people = await screen.findByRole('group', { name: 'People in Acme' });
    expect(
      within(people)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringContaining('Bea'),
      expect.stringContaining('Cy'),
      expect.stringContaining('Ana Silva'),
    ]);
  });

  test('a person on the brain with a role this version does not know is offered as already in it', async () => {
    const h = mountPeople();
    await screen.findByRole('button', { name: 'Invite people' });
    const members = directBrainMembers('owner', [
      { ...SETTINGS_API_ACCOUNT, userId: SETTINGS_API_ACCOUNT.id, role: 'owner' },
      { ...ANA, role: 'editor' },
    ]);
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: members.map((member) =>
        member.user.id === ANA.userId ? { ...member, role: 'commenter' } : member,
      ),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    await openInvite(h);
    const people = await screen.findByRole('group', { name: 'People in Acme' });
    await vi.waitFor(() =>
      expect(within(people).getByRole('option', { name: /Ana Silva/ }).textContent).toContain(
        'Already in Docs',
      ),
    );
    expect(within(people).getByRole('option', { name: /Ana Silva/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('a new email joins the workspace as a Member with Viewer or Editor on the brain, in one invitation', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    const suggestion = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(suggestion.textContent).toContain('New to Acme · joins as a Member');
    await h.user.keyboard('{Enter}');

    expect(
      within(row(dialog, 'dana@northwind.test')).getByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    expect(await rowRoles(h, dialog, 'dana@northwind.test')).toEqual(['Viewer', 'Editor']);
    await choose(h, dialog, 'Bea');
    expect(await rowRoles(h, dialog, 'Bea')).toEqual(['Viewer', 'Editor', 'Owner']);

    await h.user.click(
      within(row(dialog, 'dana@northwind.test')).getByRole('combobox', {
        name: 'Role for dana@northwind.test',
      }),
    );
    await h.user.click(await screen.findByRole('option', { name: 'Editor' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));

    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sent(h.fake, 'brains.members.add')).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
    ]);
    expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
      expect.objectContaining({
        email: 'dana@northwind.test',
        role: 'member',
        brains: [{ brainId: DOCS_ID, role: 'editor' }],
      }),
    ]);
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'success', title: 'Invited Bea' }),
          expect.objectContaining({ type: 'success', title: 'Invite sent to dana@northwind.test' }),
        ]),
      ),
    );
  });

  test('a pasted list sorts into members, new people, invalid addresses and people already on the brain, and only the first two are counted', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await h.user.click(field(dialog));
    pasteText(
      field(dialog),
      'bea@example.com, dana@northwind.test, priya@northwind, ana@example.com',
    );
    await vi.waitFor(() => expect(rows(dialog)).toHaveLength(4));

    expect(within(row(dialog, 'Bea')).getByText('bea@example.com')).toBeVisible();
    expect(
      within(row(dialog, 'dana@northwind.test')).getByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    expect(
      within(row(dialog, 'priya@northwind')).getByText('Not a valid email address'),
    ).toBeVisible();
    expect(within(row(dialog, 'Ana Silva')).getByText('Already in Docs')).toBeVisible();
    expect(within(row(dialog, 'Ana Silva')).queryByRole('combobox')).toBeNull();
    expect(within(dialog).getByText('4 people')).toBeVisible();

    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    await vi.waitFor(() => expect(sent(h.fake, 'workspaces.invitations.create')).toHaveLength(1));
    expect(sent(h.fake, 'brains.members.add')).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
    ]);
  });

  test('the seat sentence shows once someone new is listed, in a subscribed workspace', async () => {
    const h = mountPeople(docs(), {
      ...OWNER_OF_ACME,
      plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
      billing: { status: 'active', cancelAt: null },
    });
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    expect(within(dialog).queryByTestId('invite-seat-notice')).toBeNull();
    await typeEmail(h, dialog, 'dana@northwind.test{Enter}');
    await vi.waitFor(() =>
      expect(within(dialog).getByTestId('invite-seat-notice').textContent).toBe(
        'Each new person who accepts adds a paid seat.',
      ),
    );
    expect(within(dialog).getByRole('button', { name: 'How seats are billed' })).toBeVisible();
  });

  test('a plain Member sees an outsider’s email greyed with who can invite, and cannot add it', async () => {
    const h = mountPeople(docs({ role: 'editor' }), MEMBER_OF_ACME);
    const dialog = await openInvite(h);
    const people = await screen.findByRole('group', { name: 'People in Acme' });
    await vi.waitFor(() => expect(within(people).getAllByRole('option')).toHaveLength(3));
    const popup = people.closest('[data-slot="combobox-content"]');
    if (!(popup instanceof HTMLElement)) throw new Error('no suggestion list');
    expect(within(popup).queryByText(/Type their email/)).toBeNull();
    await typeEmail(h, dialog, 'dana@northwind.test');
    const blocked = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked.textContent).toContain('Only Owners and Admins of Acme can invite new people.');
    await h.user.keyboard('{Enter}');
    expect(rows(dialog)).toEqual([]);
    await h.user.click(blocked, { force: true });
    expect(rows(dialog)).toEqual([]);

    await h.user.clear(field(dialog));
    await choose(h, dialog, 'Cy');
    expect(rows(dialog)).toHaveLength(1);
  });

  test('a Member under company access invites people at their own domain, and sees others greyed', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
    });
    const dialog = await openInvite(h);
    expect(
      await screen.findByText(exactTextContent('Not in Acme? Type their email to invite them.')),
    ).toBeVisible();
    await typeEmail(h, dialog, 'dana@northwind.test');
    const blocked = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked.textContent).toContain(
      'You can invite only people with an @example.com email address.',
    );
    await h.user.clear(field(dialog));
    await h.user.keyboard('kim@example.com{Enter}');
    expect(
      within(row(dialog, 'kim@example.com')).getByText(exactTextContent('Joins Acme as a Member')),
    ).toBeVisible();
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
        expect.objectContaining({
          email: 'kim@example.com',
          brains: [{ brainId: DOCS_ID, role: 'viewer' }],
        }),
      ]),
    );
  });

  test('when everyone in the workspace is already on the brain, the field still takes an email', async () => {
    const h = mountPeople(docs({ people: [ANA] }));
    const dialog = await openInvite(h);
    expect(
      await screen.findByText(
        exactTextContent(
          'Everyone in Acme is already in Docs. Type an email to invite someone new.',
        ),
      ),
    ).toBeVisible();
    await h.user.keyboard('dana@northwind.test{Enter}');
    expect(
      within(row(dialog, 'dana@northwind.test')).getByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });

  test('a brain everyone in the workspace can edit invites new people as Editors, with no other role to pick', async () => {
    const h = mountPeople(docs({ audience: 'team' }));
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test{Enter}');
    const invited = row(dialog, 'dana@northwind.test');
    expect(within(invited).queryByRole('combobox')).toBeNull();
    expect(within(invited).getByText('Editor')).toBeVisible();
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
        expect.objectContaining({ brains: [{ brainId: DOCS_ID, role: 'editor' }] }),
      ]),
    );
  });

  test('one refused invitation keeps its row with the reason, while the members are added', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await typeEmail(h, dialog, 'dana@northwind.test{Enter}');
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
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    const reason = await within(dialog).findByRole('alert');
    expect(reason.textContent).toContain('this address reached its limit of 10 invitations');
    expect(rows(dialog)).toHaveLength(1);
    expect(await screen.findByRole('dialog', { name: 'Invited Bea' })).toBeTruthy();
  });

  test('an email typed but not yet added is counted and invited with the rest', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await typeEmail(h, dialog, 'dana@northwind.test');
    const invite = within(dialog).getByRole('button', { name: 'Invite 2 people', hidden: true });
    expect(within(dialog).getByText('2 people')).toBeVisible();
    await h.user.click(invite);

    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
      expect.objectContaining({
        email: 'dana@northwind.test',
        brains: [{ brainId: DOCS_ID, role: 'viewer' }],
      }),
    ]);
  });

  test('an invitation whose email did not send gets only the warning, and the member added keeps theirs', async () => {
    const h = mountPeople();
    h.fake.invitationEmail = 'failed';
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await typeEmail(h, dialog, 'dana@northwind.test{Enter}');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          title: "Invitation created, but the email didn't send. Copy the link to share it.",
          description: 'dana@northwind.test',
        }),
      ),
    );
    expect(
      shownToasts()
        .filter((toast) => toast.type === 'success')
        .map((toast) => toast.title),
    ).toEqual(['Invited Bea']);
  });

  test('an address longer than an email can be is not valid', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    const long = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.test`;
    await h.user.click(field(dialog));
    pasteText(field(dialog), `${long}, dana@northwind.test`);
    await vi.waitFor(() => expect(rows(dialog)).toHaveLength(2));
    expect(within(row(dialog, long)).getByText('Not a valid email address')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });

  test('a person whose name is their email is shown by it once', async () => {
    const dee = inWorkspace('dee', 'dee@example.com', null);
    const h = mountPeople(docs({ people: [BEA, CY, ANA, dee] }));
    const dialog = await openInvite(h);
    await choose(h, dialog, 'dee@example.com');
    expect(row(dialog, 'dee@example.com').textContent?.split('dee@example.com')).toHaveLength(2);
  });

  test('an address with a pending invitation is greyed before sending, saying what can be done', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), elsewhere()] }, [
      PLAYBOOK,
    ]);
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'lee@harbor.test');
    await vi.waitFor(async () => {
      const option = await screen.findByRole('option', { name: /lee@harbor\.test/ });
      expect(option).toHaveAttribute('aria-disabled', 'true');
      expect(option.textContent).toContain(
        'Already invited to Acme. You can add them to Docs once they join.',
      );
    });
    await h.user.clear(field(dialog));
    await h.user.keyboard('dana@northwind.test');
    const already = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(already).toHaveAttribute('aria-disabled', 'true');
    expect(already.textContent).toContain('Already invited to Docs.');
    expect(within(dialog).getByRole('button', { name: 'Invite', hidden: true })).toBeDisabled();
  });

  test('a Member under company access told after sending that someone else invited the address is told only that, and it is no longer counted', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
      invitations: [{ ...elsewhere(), id: 'inv_kim', email: 'kim@example.com' }],
    });
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'kim@example.com{Enter}');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(
        within(row(dialog, 'kim@example.com')).getByText(
          exactTextContent('Already invited to Acme.'),
        ),
      ).toBeVisible(),
    );
    expect(within(dialog).getByRole('button', { name: 'Invite' })).toBeDisabled();
    expect(sent(h.fake, 'workspaces.invitations.create')).toHaveLength(1);
  });

  test('a Member under company access sees an address someone else invited to this brain greyed before sending', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
      invitations: [{ ...onlyDocs(), id: 'inv_kim', email: 'kim@example.com' }],
    });
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'kim@example.com');
    const option = await screen.findByRole('option', { name: /kim@example\.com/ });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(option.textContent).toContain('Already invited to Docs.');
  });

  test('a Member under company access can select an address someone else invited to this brain after the invitation expires', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
      invitations: [{ ...onlyDocs(-1), id: 'inv_kim', email: 'kim@example.com' }],
    });
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'kim@example.com');
    await screen.findByRole('option', { name: /kim@example\.com/ });
    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(row(dialog, 'kim@example.com')).toBeVisible());
    expect(within(dialog).getByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });

  test('while the invitations cannot be read, a typed email is not offered as new, and Try again reads them', async () => {
    const h = mountPeople();
    const stop = h.fake.failEvery(
      'workspaces.invitations.list',
      { status: 500 },
      (request) => request.params.brainId === undefined,
    );
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    await screen.findByText(
      (_, el) =>
        el?.getAttribute('role') === 'status' && el.textContent === 'No one in Acme matches.',
    );
    expect(screen.queryByRole('option', { name: /dana@northwind\.test/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Invite', hidden: true })).toBeDisabled();
    await h.user.keyboard('{Escape}');
    const failure = await within(dialog).findByRole('alert');
    expect(failure.textContent).toContain("Couldn't check who's already invited.");

    stop();
    await h.user.click(within(failure).getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
    await typeEmail(h, dialog, 'dana@northwind.test');
    const option = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(option.textContent).toContain('New to Acme');
  });

  test('an address retyped after it is already listed is cleared when the suggestions close', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test{Enter}');
    await typeEmail(h, dialog, 'dana@northwind.test');
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(field(dialog)).toHaveValue(''));
    expect(rows(dialog)).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });
});

type Invitation = NonNullable<SettingsApiWorkspaceSeed['invitations']>[number];

function invitationDates(expiresInDays: number): Pick<Invitation, 'createdAt' | 'expiresAt'> {
  const expiresAt = Date.now() + expiresInDays * 86_400_000;
  return {
    createdAt: new Date(expiresAt - INVITATION_LIFETIME_DAYS * 86_400_000).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

function pending(): Invitation {
  return {
    kind: 'workspace',
    id: 'inv_dana',
    email: 'dana@northwind.test',
    role: 'member',
    status: 'pending',
    ...invitationDates(2),
    brains: [
      { brainId: DOCS_ID, role: 'editor' },
      { brainId: PLAYBOOK_ID, role: 'viewer' },
    ],
  };
}

function onlyDocs(expiresInDays = 1): Invitation {
  return {
    kind: 'workspace',
    id: 'inv_ivy',
    email: 'ivy@harbor.test',
    role: 'member',
    status: 'pending',
    ...invitationDates(expiresInDays),
    brains: [{ brainId: DOCS_ID, role: 'viewer' }],
  };
}

function elsewhere(): Invitation {
  return {
    kind: 'workspace',
    id: 'inv_lee',
    email: 'lee@harbor.test',
    role: 'member',
    status: 'pending',
    ...invitationDates(2),
    brains: [{ brainId: PLAYBOOK_ID, role: 'viewer' }],
  };
}

describe('Invited, on People and access', () => {
  test('lists the pending invitations that give this brain, with the role each gives', async () => {
    mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), elsewhere()] }, [PLAYBOOK]);
    const invited = await screen.findByRole('table', { name: 'Invited' });
    const shown = within(invited)
      .getAllByRole('row')
      .slice(1)
      .map((entry) => entry.textContent ?? '');
    expect(shown).toEqual([expect.stringMatching(/dana@northwind\.test.*Invited.*Editor/)]);
    expect(screen.getByRole('heading', { name: 'Invited · 1' })).toBeVisible();
    expect(screen.getByText(/when they accept/).textContent).toBe(
      'They join Acme when they accept, and get their role here.',
    );
  });

  test('lists an invitation whose brain role this version does not know, with no role beside it', async () => {
    mountPeople(
      docs(),
      {
        ...OWNER_OF_ACME,
        invitations: [
          pending(),
          { ...onlyDocs(), brains: [{ brainId: DOCS_ID, role: 'commenter' }] },
        ],
      },
      [PLAYBOOK],
    );
    const invited = await screen.findByRole('table', { name: 'Invited' });
    const roleOf = (email: string) => {
      const entry = within(invited).getByText(email).closest('tr');
      if (entry === null) throw new Error(`no row for ${email}`);
      return within(entry).getAllByRole('cell')[1]?.textContent;
    };
    expect(roleOf('dana@northwind.test')).toBe('Editor');
    expect(roleOf('ivy@harbor.test')).toBe('');
  });

  test('a brain Editor who cannot invite to the workspace sees who is invited, with nothing to change', async () => {
    mountPeople(docs({ role: 'editor' }), { ...MEMBER_OF_ACME, invitations: [pending()] }, [
      PLAYBOOK,
    ]);
    const invited = await screen.findByRole('table', { name: 'Invited' });
    expect(within(invited).getByText('dana@northwind.test')).toBeVisible();
    expect(within(invited).queryByRole('button')).toBeNull();
  });

  test('canceling names the workspace and every brain the invitation gives, then removes it', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending()] }, [PLAYBOOK]);
    await screen.findByRole('table', { name: 'Invited' });
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for dana@northwind.test' }),
    );
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Copy link', 'Resend invite', 'Cancel invitation']);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Cancel invitation' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Cancel dana@northwind.test’s invitation?',
    });
    expect(
      within(confirm).getByText(
        (_, el) =>
          el?.textContent ===
          'They won’t join Acme, and they won’t get Docs or Sales Playbook. You can invite them again later.',
        { selector: '[data-slot="alert-dialog-description"]' },
      ),
    ).toBeVisible();
    const cancel = within(confirm).getByRole('button', { name: 'Cancel invitation' });
    expect(cancel).toHaveAttribute('data-variant', 'destructive');
    await h.user.click(cancel);

    await vi.waitFor(() => expect(screen.queryByRole('table', { name: 'Invited' })).toBeNull());
    expect(
      h.fake.requests.filter((request) => request.operation === 'workspaces.invitations.delete'),
    ).toHaveLength(1);
    expect(
      await screen.findByRole('dialog', {
        name: 'Invitation for dana@northwind.test canceled',
      }),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.getByRole('heading', { name: 'People with access' })).toHaveFocus(),
    );
  });

  test('a canceled invitation leaves Invited as soon as the cancel is confirmed, while the brain’s invitations are still being read again', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), onlyDocs()] }, [
      PLAYBOOK,
    ]);
    const invited = await screen.findByRole('table', { name: 'Invited' });
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for dana@northwind.test' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Cancel dana@northwind.test’s invitation?',
    });
    const reread = h.fake.hold('workspaces.invitations.list', {
      phase: 'request',
      only: (request) => request.params.brainId !== undefined,
    });
    onTestFinished(() => reread.release());

    await h.user.click(within(confirm).getByRole('button', { name: 'Cancel invitation' }));
    await reread.reached;

    expect(
      await screen.findByRole('dialog', {
        name: 'Invitation for dana@northwind.test canceled',
      }),
    ).toBeTruthy();
    expect(within(invited).queryByText('dana@northwind.test')).toBeNull();
    expect(within(invited).getByText('ivy@harbor.test')).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Invited · 1' })).toHaveFocus(),
    );
  });

  test('Resend is offered only when you can share every brain the invitation gives', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), onlyDocs()] }, [
      { ...PLAYBOOK, role: 'viewer' },
    ]);
    const openMenu = async (email: string) => {
      await h.user.click(await screen.findByRole('button', { name: `More actions for ${email}` }));
      return screen.findByRole('menu');
    };
    const docsOnly = await openMenu('ivy@harbor.test');
    await within(docsOnly).findByRole('menuitem', { name: 'Resend invite' });
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    const both = await openMenu('dana@northwind.test');
    expect(
      within(both)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Copy link', 'Cancel invitation']);
  });

  test('canceling before the invitation’s other brains can be read says they may go too', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending()] }, [PLAYBOOK]);
    h.fake.failEvery(
      'workspaces.invitations.list',
      { status: 500 },
      (request) => request.params.brainId === undefined,
    );
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for dana@northwind.test' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Cancel dana@northwind.test’s invitation?',
    });
    expect(
      within(confirm).getByText(
        (_, el) =>
          el?.textContent ===
          'They won’t join Acme, and they won’t get Docs or any other brain it gives. You can invite them again later.',
        { selector: '[data-slot="alert-dialog-description"]' },
      ),
    ).toBeVisible();
  });

  test('when the invitations cannot be read, Invited says so and reads them again', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending()] }, [PLAYBOOK]);
    const stop = h.fake.failEvery(
      'workspaces.invitations.list',
      { status: 500 },
      (request) => request.params.brainId !== undefined,
    );
    const failure = (await screen.findByText("Couldn't load the invitations.")).closest(
      '[role="alert"]',
    );
    if (!(failure instanceof HTMLElement)) throw new Error('no alert');
    stop();
    await h.user.click(within(failure).getByRole('button', { name: 'Try again' }));
    const invited = await screen.findByRole('table', { name: 'Invited' });
    expect(within(invited).getByText('dana@northwind.test')).toBeVisible();
  });

  test('a Member who sent an invitation can cancel it here, after a confirmation naming its brain', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
    });
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'kim@example.com{Enter}');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    await screen.findByRole('table', { name: 'Invited' });
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for kim@example.com' }),
    );
    const menu = await screen.findByRole('menu');
    await within(menu).findByRole('menuitem', { name: 'Cancel invitation' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Copy link', 'Cancel invitation']);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Cancel invitation' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Cancel kim@example.com’s invitation?',
    });
    expect(
      within(confirm).getByText(
        (_, el) =>
          el?.textContent ===
          'They won’t join Acme, and they won’t get Docs. You can invite them again later.',
        { selector: '[data-slot="alert-dialog-description"]' },
      ),
    ).toBeVisible();
    await h.user.click(within(confirm).getByRole('button', { name: 'Cancel invitation' }));
    await vi.waitFor(() => expect(screen.queryByRole('table', { name: 'Invited' })).toBeNull());
    expect(sent(h.fake, 'workspaces.invitations.delete')).toHaveLength(1);
  });

  test('an invitation sent from the dialog appears under Invited', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test{Enter}');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    const invited = await screen.findByRole('table', { name: 'Invited' });
    expect(within(invited).getByText('dana@northwind.test')).toBeVisible();
  });
});
