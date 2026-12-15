import { brainMemberCapabilities } from '@inkeep/openknowledge-core/public-api';
import { notifyManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import { workspaceActiveMembersReadOptions } from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { thisPageCloudServer } from '@/lib/storage-scope';
import { BrainPeopleSection } from './BrainPeopleSection';

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.userId,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: DOCS_PATH,
};

const ALEX = {
  userId: 'user_alex_000000000000000000000000',
  name: 'Alex',
  email: 'alex@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;
const BEA = {
  userId: 'user_bea_0000000000000000000000000',
  name: 'Bea',
  email: 'bea@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;
const CY = {
  userId: 'user_cy_00000000000000000000000000',
  name: 'Cy',
  email: 'cy@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;

function docs(overrides: Partial<SettingsApiBrainSeed>): SettingsApiBrainSeed {
  return {
    brainId: BRAIN_ID,
    workspaceId: WORKSPACE_ID,
    name: 'Docs',
    alias: 'docs',
    audience: 'team',
    role: 'owner',
    people: [],
    ...overrides,
  };
}

const READ_ONLY_ACCESS = {
  state: 'read_only',
  readOnlyAt: '2026-10-01T00:00:00.000Z',
} as const;

function mountPeople(
  seed: SettingsApiBrainSeed,
  lostAccess: () => void = () => undefined,
  access?: SettingsApiWorkspaceSeed['access'],
) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainPeopleSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          lostAccess={lostAccess}
          fileLink={(hash) => <FileAnchor href={`/acme/docs/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Try again</Button>
            </div>
          )}
        />
      ),
    {
      brainPath: DOCS_PATH,
      workspaces: [
        {
          workspaceId: WORKSPACE_ID,
          name: 'Acme',
          alias: 'acme',
          role: 'member',
          ...(access === undefined ? {} : { access }),
        },
      ],
      brains: [seed],
    },
  );
}

type Harness = ReturnType<typeof mountPeople>;

function sent(fake: SettingsApiFake, operation: SettingsApiFake['requests'][number]['operation']) {
  return fake.requests.filter((request) => request.operation === operation);
}

function peopleRows(behindDialog = false): string[] {
  const table = screen.getByRole('table', {
    name: /^People with (direct )?access$/,
    hidden: behindDialog,
  });
  return within(table)
    .getAllByRole('row', { hidden: behindDialog })
    .slice(1)
    .map((row) => within(row).getAllByRole('cell', { hidden: behindDialog })[0]?.textContent ?? '');
}

const DEE = {
  userId: 'user_dee_0000000000000000000000000',
  name: 'Dee',
  email: 'dee@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;

const PEOPLE_FIELD = 'Add people by name or email';

async function refreshBrainOnly(
  h: Harness,
  change: Partial<Pick<SettingsApiBrainSeed, 'workspaceId' | 'audience'>>,
): Promise<void> {
  const state = h.fake.brains.get(BRAIN_ID);
  if (state === undefined) throw new Error('Expected the Docs brain');
  state.brain = { ...state.brain, ...change };
  await act(() =>
    h.queries.invalidateQueries({
      queryKey: settingsKeys(SCOPE.accountId).brain(BRAIN_ID),
      exact: true,
    }),
  );
}

async function failMembersRefresh(h: Harness): Promise<void> {
  h.fake.failNext('brains.members.list', { status: 500 });
  await act(() =>
    h.queries.invalidateQueries({ queryKey: settingsKeys(SCOPE.accountId).brainMembers(BRAIN_ID) }),
  );
}

async function openLeave(h: Harness): Promise<HTMLElement> {
  const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
  await h.user.click(within(menu).getByRole('menuitem', { name: 'Leave brain' }));
  return screen.findByRole('alertdialog', { name: 'Leave Docs?' });
}

async function openMakePrivate(h: Harness): Promise<HTMLElement> {
  await h.user.click(await generalAccess());
  await h.user.click(await screen.findByRole('option', { name: /Only people added/ }));
  return screen.findByRole('alertdialog', { name: 'Make Docs private?' });
}

async function losingRows(dialog: HTMLElement): Promise<string[]> {
  const table = await within(dialog).findByRole('table');
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]?.textContent ?? '');
}

function keepRoleButton(dialog: HTMLElement, name: string): Promise<HTMLElement> {
  return within(dialog).findByRole('button', { name: roleName(name) });
}

async function keep(h: Harness, dialog: HTMLElement, name: string, role: string): Promise<void> {
  await h.user.click(await keepRoleButton(dialog, name));
  const label = roleName(name);
  const menu = page.getByRole('menu', { name: label });
  const choice = menu.getByRole('menuitemradio', { name: role, exact: true });
  await waitFor(() => {
    within(dialog).getByRole('button', { name: label, expanded: true });
    choice.element();
  });
  await h.user.click(choice);
}

function describedBy(dialog: HTMLElement): string {
  return (dialog.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

const LONG_PEOPLE = [
  {
    userId: 'user_long_lead_000000000000000000',
    name: 'Lead Review Account',
    email: 'lead-review-account@long-mail.example',
    workspaceIds: [WORKSPACE_ID],
    role: null,
  },
  {
    userId: 'user_long_writer_0000000000000000',
    name: 'Writer Review Account',
    email: 'writer-review-account@long-mail.example',
    workspaceIds: [WORKSPACE_ID],
    role: null,
  },
  {
    userId: 'user_long_reader_0000000000000000',
    name: 'Reader Review Account',
    email: 'reader-review-account@long-mail.example',
    workspaceIds: [WORKSPACE_ID],
    role: null,
  },
] as const;

async function fitsWhole(text: HTMLElement): Promise<boolean> {
  const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(text);
  const font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
  const shown = text.textContent ?? '';
  await document.fonts.load(font, shown);
  expect(document.fonts.check(font, shown)).toBe(true);
  return text.scrollWidth <= text.clientWidth;
}

async function shownWhole(control: HTMLElement, dialog: HTMLElement): Promise<boolean> {
  const box = control.getBoundingClientRect();
  const frame = scrollingAncestor(await within(dialog).findByRole('table')).getBoundingClientRect();
  return (
    control.scrollWidth <= control.clientWidth && box.left >= frame.left && box.right <= frame.right
  );
}

function scrolls(element: Element): boolean {
  return element.scrollHeight > element.clientHeight + 1;
}

function scrollingAncestor(element: HTMLElement): HTMLElement {
  let current = element.parentElement;
  while (current !== null && getComputedStyle(current).overflowY !== 'auto')
    current = current.parentElement;
  if (current === null) throw new Error('The table has no scrolling ancestor.');
  return current;
}

async function openInvite(h: Harness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Invite people' }));
  const dialog = await screen.findByRole('dialog', { name: 'Invite people to Docs' });
  await within(dialog).findByRole('combobox', { name: PEOPLE_FIELD });
  return dialog;
}

async function pick(h: Harness, dialog: HTMLElement, name: string): Promise<void> {
  await h.user.click(within(dialog).getByRole('combobox', { name: /Add (people|more)/ }));
  await h.user.click(await screen.findByRole('option', { name: new RegExp(name) }));
}

async function chooseRole(
  h: Harness,
  dialog: HTMLElement,
  person: string,
  role: string,
): Promise<void> {
  await vi.waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));
  await h.user.click(within(dialog).getByRole('combobox', { name: `Role for ${person}` }));
  await h.user.click(await screen.findByRole('option', { name: role }));
}

async function generalAccess(): Promise<HTMLElement> {
  return screen.findByRole('combobox', { name: 'Workspace access' });
}

function roleName(name: string): RegExp {
  return new RegExp(`, role for ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\. .+)?$`);
}

function roleLabelBehindDialog(name: string): string | undefined {
  return [...document.querySelectorAll('button[aria-label]')]
    .map((button) => button.getAttribute('aria-label') ?? '')
    .find((label) => roleName(name).test(label));
}

function roleButton(name: string): Promise<HTMLElement> {
  return screen.findByRole('button', { name: roleName(name) });
}

async function openRoleMenu(h: Harness, name: string): Promise<HTMLElement> {
  await h.user.click(await roleButton(name));
  return screen.findByRole('menu');
}

async function openActionsMenu(h: Harness, name: string): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: `More actions for ${name}` }));
  return screen.findByRole('menu');
}

function menuItemDisabled(item: HTMLElement): boolean {
  return item.getAttribute('aria-disabled') === 'true' || item.hasAttribute('data-disabled');
}

describe('Brain People and access', () => {
  test('an Owner changes Workspace access with an enabled control', async () => {
    mountPeople(docs({ role: 'owner' }));
    expect((await generalAccess()).hasAttribute('data-disabled')).toBe(false);
  });

  test.each([
    {
      reader: 'an Editor',
      seed: docs({ audience: 'team', role: 'editor', people: [{ ...ALEX, role: 'owner' }] }),
      value: 'Everyone in Acme',
    },
    {
      reader: 'a Viewer',
      seed: docs({ audience: 'restricted', role: 'viewer', people: [{ ...ALEX, role: 'owner' }] }),
      value: 'Only people added',
    },
  ])(
    '$reader sees Workspace access as text with no control and no reason line',
    async ({ seed, value }) => {
      mountPeople(seed);
      const region = await screen.findByRole('region', { name: 'Workspace access' });
      expect(await within(region).findByText(value, { exact: true })).toBeTruthy();
      expect(within(region).queryByRole('combobox')).toBeNull();
      expect(screen.queryByText("You can't change who has access to this brain.")).toBeNull();
    },
  );

  test.each([
    { audience: 'team', sentence: 'Everyone in Acme can open and edit' },
    { audience: 'restricted', sentence: 'Only people added can open' },
  ] as const)(
    'Workspace access says what a $audience brain means, for the control too',
    async ({ audience, sentence }) => {
      mountPeople(docs({ audience, people: [{ ...ALEX, role: 'owner' }] }));
      const description = await screen.findByText(sentence);
      expect(screen.getByRole('region', { name: 'Workspace access' })).toBeTruthy();
      expect((await generalAccess()).getAttribute('aria-describedby')?.split(' ')).toContain(
        description.id,
      );
    },
  );

  test.each([
    {
      workspace: 'writable',
      access: undefined,
      teamDescription: 'Everyone in Acme can open and edit',
      confirmation: 'Everyone in Acme can open and edit it.',
      success: 'Everyone in Acme can edit Docs',
    },
    {
      workspace: 'read-only',
      access: READ_ONLY_ACCESS,
      teamDescription: 'Everyone in Acme can open',
      confirmation: 'Everyone in Acme can open it.',
      success: 'Everyone in Acme can open Docs',
    },
  ])(
    'opening a private brain in a $workspace workspace describes what everyone can do',
    async ({ access, teamDescription, confirmation, success }) => {
      const h = mountPeople(
        docs({ audience: 'restricted', people: [{ ...ALEX, role: 'viewer' }] }),
        undefined,
        access,
      );
      await h.user.click(await generalAccess());
      const team = await screen.findByRole('option', { name: /Everyone in Acme/ });
      expect.soft(team).toHaveAccessibleName(`Everyone in Acme ${teamDescription}`);
      await h.user.click(team);
      const dialog = await screen.findByRole('alertdialog', {
        name: 'Open Docs to everyone in Acme?',
      });
      expect
        .soft(dialog)
        .toHaveAccessibleDescription(
          `${confirmation} Guests still see only the files shared with them.`,
        );
      expect(sent(h.fake, 'brains.audience.update')).toHaveLength(0);
      const confirm = within(dialog).getByRole('button', { name: 'Open to everyone' });
      let toastText: string | null = null;
      const observer = new MutationObserver(() => {
        const [toast, duplicate] = shownNotices().filter(({ title }) =>
          /^Everyone in Acme can .+ Docs$/.test(title ?? ''),
        );
        if (toast && !duplicate) {
          toastText = toast.title ?? null;
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      onTestFinished(() => observer.disconnect());
      await h.user.click(confirm);
      await vi.waitFor(() => expect(toastText, 'Workspace access success toast').not.toBeNull());
      expect.soft(toastText).toBe(success);
      await vi.waitFor(() =>
        expect(sent(h.fake, 'brains.audience.update').map((request) => request.body)).toEqual([
          expect.objectContaining({ audience: 'team', keep: [] }),
        ]),
      );
      await vi.waitFor(async () =>
        expect((await generalAccess()).textContent).toContain('Everyone in Acme'),
      );
      expect.soft(await generalAccess()).toHaveAccessibleDescription(teamDescription);
    },
  );

  test.for([
    {
      app: 'web',
      bridge: undefined,
      message:
        "This version of OpenKnowledge can't read who can open this brain. Reload the page to get the latest version.",
    },
    {
      app: 'desktop',
      bridge: { config: { cloudServer: thisPageCloudServer() } },
      message:
        "This version of OpenKnowledge can't read who can open this brain. Update OpenKnowledge to continue.",
    },
  ])(
    'in the $app app, a brain audience this version does not know says how to get a version that can read it instead of guessing who can open it',
    async ({ bridge, message }) => {
      if (bridge !== undefined) {
        vi.stubGlobal('okDesktop', bridge);
        onTestFinished(() => {
          vi.unstubAllGlobals();
        });
      }
      const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'owner' }] }));
      await screen.findByRole('region', { name: 'Workspace access' });
      h.fake.replaceEveryAnswer('brains.audience.get', {
        brainId: BRAIN_ID,
        workspaceId: SCOPE.workspaceId,
        audience: 'organization',
        preview: 'preview_1',
        inheritedMembers: [],
      });
      await act(() => h.queries.invalidateQueries());

      expect((await screen.findByRole('alert')).textContent).toBe(message);
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Workspace access' })).toBeNull();
    },
  );

  test('a read-only workspace Editor sees that everyone can open the brain', async () => {
    mountPeople(
      docs({ audience: 'team', role: 'editor', people: [{ ...ALEX, role: 'owner' }] }),
      undefined,
      READ_ONLY_ACCESS,
    );
    const region = await screen.findByRole('region', { name: 'Workspace access' });
    const description = await within(region).findByText(/^Everyone in Acme can /);
    expect(description.textContent).toBe('Everyone in Acme can open');
  });

  test('a named Viewer in a brain open to everyone shows the Editor access they have, and the menu keeps Viewer checked but greyed out with the reason', async () => {
    const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'viewer' }] }));
    const trigger = await roleButton('Alex');
    expect(trigger.textContent).toContain('Editor');
    expect(trigger.getAttribute('aria-label')).toBe(
      'Editor, role for Alex. Everyone in Acme can edit this brain.',
    );
    const menu = await openRoleMenu(h, 'Alex');
    const viewer = within(menu).getByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer.getAttribute('aria-checked')).toBe('true');
    expect(viewer.getAttribute('aria-disabled')).toBe('true');
    expect(
      within(menu).getByRole('menuitemradio', { name: 'Editor' }).getAttribute('aria-checked'),
    ).toBe('false');
    expect(menu.textContent).toContain(
      'Everyone in Acme can edit this brain, so Viewer has no effect right now.',
    );
  });

  test('in a read-only workspace a named Viewer in a brain open to everyone shows Viewer with no mark and no note', async () => {
    mountPeople(
      docs({ audience: 'team', people: [{ ...ALEX, role: 'viewer' }] }),
      undefined,
      READ_ONLY_ACCESS,
    );
    const table = await screen.findByRole('table', { name: /^People with (direct )?access$/ });
    await within(table).findByText('Alex');
    const row = within(table).getByText('Alex').closest('tr');
    expect(row?.textContent).toContain('Viewer');
    expect(row?.textContent).not.toContain('Editor');
    expect(screen.queryByRole('img', { name: /can edit this brain/ })).toBeNull();
    expect(document.body.textContent).not.toContain('has no effect right now');
  });

  test('in a read-only workspace an Owner can still change Workspace access and a member’s role, but cannot invite people', async () => {
    const h = mountPeople(
      docs({ audience: 'team', role: 'owner', people: [{ ...ALEX, role: 'editor' }] }),
      undefined,
      READ_ONLY_ACCESS,
    );
    const table = await screen.findByRole('table', { name: /^People with (direct )?access$/ });
    await within(table).findByText('Alex');
    expect((await generalAccess()).hasAttribute('data-disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Invite people' })).toBeNull();
    const menu = await openRoleMenu(h, 'Alex');
    expect(
      within(menu)
        .getAllByRole('menuitemradio')
        .map((item) => item.textContent),
    ).toEqual(['Viewer', 'Editor', 'Owner']);
  });

  test('in a read-only workspace an Editor still changes and removes a Viewer’s role, which the brain allows', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        role: 'editor',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'viewer' },
          { ...CY, role: 'viewer' },
        ],
      }),
      undefined,
      READ_ONLY_ACCESS,
    );
    expect(await screen.findByText('Alex')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Invite people' })).toBeNull();
    expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More actions for Alex' })).toBeNull();

    const menu = await openRoleMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.update').map((request) => request.body)).toEqual([
        expect.objectContaining({ role: 'editor' }),
      ]),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: roleName('Bea') }).textContent).toContain('Editor'),
    );

    const actions = await openActionsMenu(h, 'Cy');
    await h.user.click(within(actions).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Cy from Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.remove').map((request) => request.params.userId)).toEqual(
        [CY.userId],
      ),
    );
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Cy'))).toBe(false));
  });

  test('a raised role says why without opening a menu, for readers who cannot change roles', async () => {
    mountPeople(docs({ audience: 'team', role: 'viewer', people: [{ ...ALEX, role: 'viewer' }] }));
    const table = await screen.findByRole('table', { name: /^People with (direct )?access$/ });
    await within(table).findByText('Alex');
    const row = within(table).getByText('Alex').closest('tr');
    if (row === null) throw new Error('No row for Alex');
    expect(
      within(row).getByRole('img', { name: 'Everyone in Acme can edit this brain' }),
    ).toBeTruthy();
    expect(row.textContent).toContain('Editor');
    expect(document.body.textContent).toContain(
      'Everyone in Acme can edit this brain, so Viewer has no effect right now.',
    );
  });

  test('a brain role this version does not know shows no role, and its menu is named for the person', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    await roleButton('Alex');
    const roster = [
      {
        userId: SETTINGS_API_ACCOUNT.userId,
        name: SETTINGS_API_ACCOUNT.name,
        email: SETTINGS_API_ACCOUNT.email,
        image: null,
        role: 'owner' as const,
        createdAt: null,
        updatedAt: null,
      },
      {
        userId: ALEX.userId,
        name: ALEX.name,
        email: ALEX.email,
        image: null,
        role: 'editor' as const,
        createdAt: null,
        updatedAt: null,
      },
    ];
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: roster.map((member) => ({
        ...member,
        inheritedFrom: 'brain' as const,
        roleVersion: '1',
        ...brainMemberCapabilities({ callerRole: 'owner', roster, member }),
        role: member.userId === ALEX.userId ? 'commenter' : member.role,
      })),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    const trigger = await screen.findByRole('button', { name: 'Role for Alex' });
    expect(trigger.textContent).toBe('');
  });

  test('a named Viewer in a private brain shows Viewer with no mark and no note', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'viewer' }] }));
    const trigger = await roleButton('Alex');
    expect(trigger.textContent).toContain('Viewer');
    expect(trigger.getAttribute('aria-label')).toBe('Viewer, role for Alex');
    const menu = await openRoleMenu(h, 'Alex');
    expect(
      within(menu).getByRole('menuitemradio', { name: 'Viewer' }).getAttribute('aria-disabled'),
    ).not.toBe('true');
    expect(menu.textContent).not.toContain('has no effect right now');
  });

  test('cancelling the Open to everyone confirm keeps the brain private', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(0);
    expect((await generalAccess()).textContent).toContain('Only people added');
  });

  test.each([
    { audience: 'restricted', roles: ['Viewer', 'Editor', 'Owner'] },
    { audience: 'team', roles: ['Viewer', 'Editor', 'Owner'] },
  ] as const)('the role menu in a $audience brain offers $roles', async ({ audience, roles }) => {
    const h = mountPeople(docs({ audience, people: [{ ...ALEX, role: 'editor' }] }));
    const menu = await openRoleMenu(h, 'Alex');
    const items = within(menu).getAllByRole('menuitemradio');
    expect(items.map((item) => item.textContent)).toEqual(roles);
    expect(items[0]?.getAttribute('aria-disabled') === 'true').toBe(audience === 'team');
    expect(within(menu).queryAllByRole('menuitem')).toEqual([]);
  });

  test('an Editor is not offered Owner and cannot touch an Owner row', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        role: 'editor',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'viewer' },
        ],
      }),
    );
    expect(await screen.findByText('Alex')).toBeTruthy();
    expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull();
    const menu = await openRoleMenu(h, 'Bea');
    expect(within(menu).queryByRole('menuitemradio', { name: 'Owner' })).toBeNull();
    expect(menuItemDisabled(within(menu).getByRole('menuitemradio', { name: 'Editor' }))).toBe(
      false,
    );
  });

  test('changing a role sends the member update and shows the new role', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.update').map((request) => request.body)).toEqual([
        expect.objectContaining({ role: 'editor' }),
      ]),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: roleName('Bea') }).textContent).toContain('Editor'),
    );
  });

  test('a changed role shows at once and stays while the answer and the next read of the list are still out', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await answer.reached;

    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Editor'));

    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    answer.release();
    await reread.reached;
    expect(
      await screen.findByRole('dialog', { name: "Bea's role changed to Editor" }),
    ).toBeTruthy();
    expect((await roleButton('Bea')).textContent).toContain('Editor');
  });

  test('a read of the list that lands while the change is out does not end the new role when the answer comes', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    const request = h.fake.hold('brains.members.update', { phase: 'request' });
    onTestFinished(() => request.release());
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await request.reached;
    await act(() =>
      h.queries.invalidateQueries({
        queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).brainMembers(BRAIN_ID),
      }),
    );
    expect((await roleButton('Bea')).textContent).toContain('Editor');

    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    request.release();
    expect(
      await screen.findByRole('dialog', { name: "Bea's role changed to Editor" }),
    ).toBeTruthy();
    await reread.reached;

    expect((await roleButton('Bea')).textContent).toContain('Editor');
  });

  test('a role change the server refuses goes back to the role held before the list is read again and names the failure', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    h.fake.failNext('brains.members.update', { status: 500 });
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await answer.reached;
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Editor'));
    const check = h.fake.hold('brains.members.list', { phase: 'request' });
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });

    answer.release();
    await check.reached;
    check.release();

    expect(
      await screen.findByRole('dialog', { name: "Couldn't change Bea's role. Try again." }),
    ).toBeTruthy();
    await reread.reached;
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Viewer'));
  });

  test('a second change made while the first still waits for its read of the list shows the second role', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const first = await openRoleMenu(h, 'Alex');
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    await h.user.click(within(first).getByRole('menuitemradio', { name: 'Editor' }));
    expect(
      await screen.findByRole('dialog', { name: "Alex's role changed to Editor" }),
    ).toBeTruthy();
    await reread.reached;
    expect((await roleButton('Alex')).textContent).toContain('Editor');
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());

    const second = await openRoleMenu(h, 'Alex');
    await h.user.click(within(second).getByRole('menuitemradio', { name: 'Viewer' }));
    await answer.reached;

    await vi.waitFor(async () =>
      expect((await roleButton('Alex')).textContent).toContain('Viewer'),
    );
  });

  test('a role change whose outcome is unknown goes back to the role held, says it is unclear, and can be sent again', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    h.fake.failNext('brains.members.update', { answer: 'none', applied: false });
    h.fake.failNext('brains.members.list', { answer: 'none', applied: false });
    const check = h.fake.hold('brains.members.list', { phase: 'request' });
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await check.reached;
    check.release();
    await reread.reached;

    expect(
      await screen.findByText(
        "It isn't clear whether the change was saved. Check the list before trying again.",
      ),
    ).toBeTruthy();
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Viewer'));

    const again = await openRoleMenu(h, 'Bea');
    await h.user.click(within(again).getByRole('menuitemradio', { name: 'Editor' }));

    expect(
      await screen.findByRole('dialog', { name: "Bea's role changed to Editor" }),
    ).toBeTruthy();
  });

  test('making someone an Owner keeps their role until the server answers', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Owner' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make Owner' }));
    await answer.reached;

    expect(await within(dialog).findByRole('button', { name: 'Making Owner' })).toBeTruthy();
    expect(roleLabelBehindDialog('Alex')).toBe('Editor, role for Alex');

    answer.release();

    await vi.waitFor(async () => expect((await roleButton('Alex')).textContent).toContain('Owner'));
  });

  test('changing your own role keeps it until the server answers', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Editor?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));
    await answer.reached;

    expect(await within(dialog).findByRole('button', { name: 'Changing role' })).toBeTruthy();
    expect(roleLabelBehindDialog(SETTINGS_API_ACCOUNT.name)).toBe(
      `Owner, role for ${SETTINGS_API_ACCOUNT.name}`,
    );
  });

  test('a named Viewer of a Team brain who makes themselves Editor is not told they will only read it', async () => {
    const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'owner' }] }));
    await roleButton('Alex');
    const roster = [
      {
        userId: SETTINGS_API_ACCOUNT.userId,
        name: SETTINGS_API_ACCOUNT.name,
        email: SETTINGS_API_ACCOUNT.email,
        image: null,
        role: 'viewer' as const,
        createdAt: null,
        updatedAt: null,
      },
      {
        userId: ALEX.userId,
        name: ALEX.name,
        email: ALEX.email,
        image: null,
        role: 'owner' as const,
        createdAt: null,
        updatedAt: null,
      },
    ];
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: roster.map((member) => ({
        ...member,
        inheritedFrom: 'brain' as const,
        roleVersion: '1',
        ...brainMemberCapabilities({ callerRole: 'editor', roster, member }),
      })),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    const menu = await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Editor?' });
    expect(dialog.textContent).not.toContain('only be able to read');
  });

  test('a role menu with no role this version knows to change to shows the role without a menu', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    await roleButton('Alex');
    const roster = [
      {
        userId: SETTINGS_API_ACCOUNT.userId,
        name: SETTINGS_API_ACCOUNT.name,
        email: SETTINGS_API_ACCOUNT.email,
        image: null,
        role: 'owner' as const,
        createdAt: null,
        updatedAt: null,
      },
      {
        userId: ALEX.userId,
        name: ALEX.name,
        email: ALEX.email,
        image: null,
        role: 'editor' as const,
        createdAt: null,
        updatedAt: null,
      },
    ];
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: roster.map((member) => {
        const capabilities = brainMemberCapabilities({ callerRole: 'owner', roster, member });
        return member.userId === ALEX.userId
          ? {
              ...member,
              inheritedFrom: 'brain' as const,
              roleVersion: '1',
              ...capabilities,
              capabilities: {
                ...capabilities.capabilities,
                changeRole: { allowed: true, reasons: [], assignableRoles: ['commenter'] },
              },
            }
          : { ...member, inheritedFrom: 'brain' as const, roleVersion: '1', ...capabilities };
      }),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull(),
    );
    const row = screen.getByText('Alex').closest('tr');
    if (row === null) throw new Error('No row for Alex');
    expect(row.textContent).toContain('Editor');
    expect(within(row).getByRole('button', { name: 'More actions for Alex' })).toBeTruthy();
  });

  test('Remove from project calls members remove and drops the row', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    const actions = screen.getByRole('button', { name: 'More actions for Bea' });
    expect(within(menu).queryAllByRole('menuitemradio')).toEqual([]);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    let dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });
    expect(dialog.textContent).toContain('They lose access to it.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(document.activeElement).toBe(actions));
    const reopened = await openActionsMenu(h, 'Bea');
    await h.user.click(within(reopened).getByRole('menuitem', { name: 'Remove from brain' }));
    dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.remove').map((request) => request.params.userId)).toEqual(
        [BEA.userId],
      ),
    );
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false));
    expect(await screen.findByRole('dialog', { name: 'Bea removed' })).toBeTruthy();
  });

  test('Remove role in a Team project says they keep Editor access and drops the row', async () => {
    const h = mountPeople(docs({ people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove role' }));
    const dialog = await screen.findByRole('alertdialog', { name: "Remove Bea's role?" });
    expect(dialog.textContent).toContain('They keep Editor access as a member of Acme.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove role' }));
    await vi.waitFor(() => expect(sent(h.fake, 'brains.members.remove')).toHaveLength(1));
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false));
  });

  test('Remove role stays disabled until retry resolves the conflicting audience', async () => {
    const h = mountPeople(docs({ people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove role' }));
    const dialog = await screen.findByRole('alertdialog', { name: "Remove Bea's role?" });
    const remove = within(dialog).getByRole('button', { name: 'Remove role' });
    await refreshBrainOnly(h, { audience: 'restricted' });
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(remove).toBeDisabled();
    const audience = h.fake.hold('brains.audience.get', { phase: 'request' });
    onTestFinished(() => audience.release());
    await h.user.click(retry);
    await audience.reached;
    expect(remove).toBeDisabled();
    audience.release();
    await within(dialog).findByText('They lose access to it.');
    expect(sent(h.fake, 'brains.members.remove')).toHaveLength(0);
  });

  test('a removed person leaves the list as soon as the removal is confirmed, while the list is still being read again', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: 'editor' },
          { ...CY, role: 'viewer' },
        ],
      }),
    );
    const menu = await openActionsMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await reread.reached;

    expect(await screen.findByRole('dialog', { name: 'Bea removed' })).toBeTruthy();
    expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false);
    expect(peopleRows().some((row) => row.includes('Cy'))).toBe(true);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'People with access' }),
      ),
    );
  });

  test('a removal the server refuses keeps the person in the list and names the failure', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    h.fake.failNext('brains.members.remove', { status: 500 });
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't remove Bea. Try again.",
    );
    expect(peopleRows(true).some((row) => row.includes('Bea'))).toBe(true);
  });

  test('a removal whose outcome cannot be read keeps the person in the list and says it is unclear', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    h.fake.failNext('brains.members.remove', { answer: 'none', applied: false });
    h.fake.failNext('brains.members.list', { answer: 'none', applied: false });
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "It isn't clear whether the change was saved. Check the list before trying again.",
    );
    expect(peopleRows(true).some((row) => row.includes('Bea'))).toBe(true);
  });

  test('Leave project in a Team project calls leave, drops your row and keeps you on the page', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }),
      lostAccess,
    );
    const dialog = await openLeave(h);
    expect(dialog.textContent).toContain('You keep Editor access as a member of Acme.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await vi.waitFor(() => expect(sent(h.fake, 'brains.leave')).toHaveLength(1));
    await vi.waitFor(() =>
      expect(peopleRows().some((row) => row.includes(SETTINGS_API_ACCOUNT.name))).toBe(false),
    );
    expect(lostAccess).not.toHaveBeenCalled();
  });

  test.each([
    {
      outcome: 'a lost answer',
      failure: { answer: 'none', applied: false },
      refresh: 'brains.audience.get',
    },
    { outcome: 'a missing role', failure: { status: 404 }, refresh: 'brains.members.list' },
  ] as const)(
    'after $outcome, Leave waits for current access even across Cancel',
    async ({ failure, refresh }) => {
      const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
      const dialog = await openLeave(h);
      h.fake.failNext('brains.leave', failure);
      const reread = h.fake.hold(refresh, { phase: 'request' });
      onTestFinished(() => reread.release());
      await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
      await reread.reached;
      await within(dialog).findByRole('alert');
      expect(within(dialog).getByRole('button', { name: 'Leave' })).toBeDisabled();
      await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      const reopened = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
      const leave = within(reopened).getByRole('menuitem', { name: 'Leave brain' });
      expect(menuItemDisabled(leave)).toBe(true);
      reread.release();
      await vi.waitFor(() => expect(menuItemDisabled(leave)).toBe(false));
      expect(sent(h.fake, 'brains.leave')).toHaveLength(1);
    },
  );

  test.each(['audience', 'direct role'])(
    'Leave requires a new confirmation after the %s changes',
    async (change) => {
      const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
      const dialog = await openLeave(h);
      const state = h.fake.brains.get(BRAIN_ID);
      if (state === undefined) throw new Error('Expected the Docs brain');
      if (change === 'audience') state.brain = { ...state.brain, audience: 'restricted' };
      else state.roleVersions.set(SETTINGS_API_ACCOUNT.userId, 2);
      await act(() => h.queries.invalidateQueries());
      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        'Who has access changed. Check the list and try again.',
      );
      expect(within(dialog).getByRole('button', { name: 'Leave' })).toBeDisabled();
      expect(sent(h.fake, 'brains.leave')).toHaveLength(0);
    },
  );

  test('a transfer that keeps Team access retires Leave and directs the user to the brain list', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    await openLeave(h);
    await refreshBrainOnly(h, { workspaceId: 'ws_other' });
    await screen.findByText('This brain moved to another workspace. Open it from the brain list.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(sent(h.fake, 'brains.leave')).toHaveLength(0);
  });

  test('a new workspace in the preview alone retires Open to everyone even if the brain stays Restricted', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Open to everyone' })).toBeEnabled();
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.brain = { ...state.brain, workspaceId: 'ws_other' };
    await act(() =>
      h.queries.invalidateQueries({
        queryKey: settingsKeys(SCOPE.accountId).brainAudience(BRAIN_ID),
        exact: true,
      }),
    );
    await screen.findByText('This brain moved to another workspace. Open it from the brain list.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.queries.getQueryData(settingsKeys(SCOPE.accountId).brain(BRAIN_ID))).toMatchObject({
      workspaceId: SCOPE.workspaceId,
      audience: 'restricted',
    });
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(0);
  });

  test('when only the brain read reports Restricted, Leave waits for agreement and a new confirmation', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    await refreshBrainOnly(h, { audience: 'restricted' });
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    const leave = within(dialog).getByRole('button', { name: 'Leave' });
    expect(leave).toBeDisabled();
    await h.user.click(retry);
    await within(dialog).findByText('Who has access changed. Check the list and try again.');
    expect(leave).toBeDisabled();
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect((await openLeave(h)).textContent).toContain("You'll lose access to it.");
    expect(sent(h.fake, 'brains.leave')).toHaveLength(0);
  });

  test('an otherwise valid Leave confirmation waits for a background read to finish', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    const leave = within(dialog).getByRole('button', { name: 'Leave' });
    expect(leave).toBeEnabled();
    const members = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => members.release());
    const refresh = h.queries.invalidateQueries({
      queryKey: settingsKeys(SCOPE.accountId).brainMembers(BRAIN_ID),
    });
    await members.reached;
    await vi.waitFor(() => expect(leave).toBeDisabled());
    members.release();
    await refresh;
    await vi.waitFor(() => expect(leave).toBeEnabled());
  });

  test('a failed background read preserves a pending Leave and its uncertain outcome', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    const answer = h.fake.hold('brains.leave', { phase: 'answer' });
    onTestFinished(() => answer.release());
    h.fake.failNext('brains.leave', { answer: 'none', applied: false });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await answer.reached;
    await failMembersRefresh(h);
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    await h.user.click(retry);
    await vi.waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(screen.getByRole('alertdialog', { name: 'Leave Docs?' })).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Leaving' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    answer.release();
    await within(dialog).findByText(
      "It isn't clear whether the change was saved. Check the list before trying again.",
    );
    expect(within(dialog).getByRole('button', { name: 'Leave' })).toBeDisabled();
    expect(sent(h.fake, 'brains.leave')).toHaveLength(1);
  });

  test('Leave project in a private project leaves the project once you have left', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ audience: 'restricted', role: 'viewer', people: [{ ...ALEX, role: 'owner' }] }),
      lostAccess,
    );
    const dialog = await openLeave(h);
    expect(dialog.textContent).toContain("You'll lose access to it.");
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await vi.waitFor(() => expect(lostAccess).toHaveBeenCalledOnce());
    expect(sent(h.fake, 'brains.leave')).toHaveLength(1);
  });

  test('the only Owner is offered no other role, and Leave project explains the fix instead of leaving', async () => {
    const h = mountPeople(docs({ role: 'owner', people: [{ ...ALEX, role: 'editor' }] }));
    const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    expect(within(menu).queryAllByRole('menuitemradio')).toEqual([]);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Leave brain' }));
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Docs yet" });
    expect(within(dialog).getByText(/Make someone else an Owner first, then leave\./)).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Got it' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent(h.fake, 'brains.leave')).toEqual([]);
  });

  test('a last-owner refusal on leaving shows the reason in the confirm', async () => {
    const h = mountPeople(docs({ role: 'owner', people: [{ ...ALEX, role: 'owner' }] }));
    const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    h.fake.failNext('brains.leave', {
      status: 409,
      data: { reason: 'last_owner', retryable: false },
    });
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Leave brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Make someone else an Owner first.',
    );
  });

  test('a leave blocked by a refused access update says the brain needs a fix, not a retry', async () => {
    const h = mountPeople(docs({ role: 'owner', people: [{ ...ALEX, role: 'owner' }] }));
    const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    h.fake.failNext('brains.leave', {
      status: 409,
      data: {
        reason: 'brain_access_blocked',
        brainId: 'brain-1',
        retryable: false,
      },
    });
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Leave brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Access to this brain can't change until we fix a problem with it.",
    );
  });

  test('Make private names who loses access, and named roles stay as they were', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...ALEX, role: 'editor' },
          { ...BEA, role: 'viewer' },
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    expect(await within(dialog).findByText('2 people will lose access')).toBeTruthy();
    await within(dialog).findByRole('table', { name: '2 people will lose access' });
    expect(describedBy(dialog)).toContain('2 people will lose access');
    expect(describedBy(dialog)).toContain(
      "They aren't added to this brain. Pick a role to keep someone.",
    );
    expect(describedBy(dialog)).not.toContain('cy@acme.test');
    expect(dialog.textContent).toContain(
      'Files shared directly, or opened to everyone in Acme, stay shared.',
    );
    expect(await losingRows(dialog)).toEqual([
      expect.stringContaining('Cycy@acme.test'),
      expect.stringContaining('Deedee@acme.test'),
    ]);
    expect(within(dialog).getByText('cy@acme.test')).toBeTruthy();
    expect((await keepRoleButton(dialog, 'Cy')).textContent).toContain('No access');
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.audience.update').map((request) => request.body)).toEqual([
        expect.objectContaining({ audience: 'restricted', keep: [] }),
      ]),
    );
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(
      await screen.findByRole('dialog', { name: 'Only people added can open Docs' }),
    ).toBeTruthy();
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Cy'))).toBe(false));
    expect(peopleRows().some((row) => row.includes('Alex'))).toBe(true);
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Viewer'));
  });

  test('keeping people sends each chosen role with the audience change in one request', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
          { ...DEE, role: null },
          { ...ALEX, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Owner');
    await keep(h, dialog, 'Dee', 'Viewer');
    await keep(h, dialog, 'Alex', 'Editor');
    expect(await within(dialog).findByText('1 person will lose access')).toBeTruthy();
    expect(describedBy(dialog)).toContain('1 person will lose access');
    expect((await keepRoleButton(dialog, 'Cy')).textContent).toContain('Owner');
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.audience.update').map((request) => request.body)).toEqual([
        expect.objectContaining({
          audience: 'restricted',
          keep: expect.arrayContaining([
            { userId: CY.userId, role: 'owner' },
            { userId: DEE.userId, role: 'viewer' },
            { userId: ALEX.userId, role: 'editor' },
          ]),
        }),
      ]),
    );
    expect(sent(h.fake, 'brains.audience.update')[0]?.body).toHaveProperty('keep.length', 3);
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(
      await screen.findByRole('dialog', { name: 'Only people added can open Docs' }),
    ).toBeTruthy();
    await vi.waitFor(async () => expect((await roleButton('Cy')).textContent).toContain('Owner'));
    expect((await roleButton('Dee')).textContent).toContain('Viewer');
    expect((await roleButton('Alex')).textContent).toContain('Editor');
    expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false);
  });

  test('keeping someone after the brain changed since the dialog opened changes nothing and says the list changed', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...ALEX, role: 'editor' },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('The Docs brain is not seeded.');
    state.people = state.people.map((person) =>
      person.userId === ALEX.userId ? { ...person, role: null } : person,
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(1);
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(state.people.find((person) => person.userId === CY.userId)?.role).toBeNull();
    expect(state.brain.audience).toBe('team');
    expect(
      await within(dialog).findByRole('table', { name: '1 person will lose access' }),
    ).toBeTruthy();
    expect(await losingRows(dialog)).toEqual([
      expect.stringContaining('Alex'),
      expect.stringContaining('Cy'),
    ]);
  });

  test('when making the brain private fails, no one is kept and the message asks to try again', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    h.fake.failNext('brains.audience.update', { status: 500 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't change who has access. Try again.",
    );
    const state = h.fake.brains.get(BRAIN_ID);
    expect(state?.people.find((person) => person.userId === CY.userId)?.role).toBeNull();
    expect(state?.brain.audience).toBe('team');
  });

  test('a private change whose answer was lost but that landed counts as done', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    h.fake.failNext('brains.audience.update', { answer: 'none', applied: true });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect(
      await screen.findByRole('dialog', { name: 'Only people added can open Docs' }),
    ).toBeTruthy();
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(1);
    await vi.waitFor(async () => expect((await roleButton('Cy')).textContent).toContain('Editor'));
  });

  test('keeping someone who has left the workspace names them and changes nothing', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    await keep(h, dialog, 'Dee', 'Viewer');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('The Docs brain is not seeded.');
    state.people = state.people.map((person) =>
      person.userId === CY.userId ? { ...person, workspaceIds: [] } : person,
    );
    h.fake.failNext('brains.audience.update', {
      status: 409,
      data: { reason: 'members_ineligible', retryable: false, userIds: [CY.userId] },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Cy is no longer in Acme. Check the list and try again.',
    );
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(1);
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(state.people.find((person) => person.userId === DEE.userId)?.role).toBeNull();
    expect(state.brain.audience).toBe('team');
    await expect.poll(async () => losingRows(dialog)).toEqual([expect.stringContaining('Dee')]);
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'Cy is no longer in Acme. Check the list and try again.',
    );
  });

  test('when making the brain private is refused, the message gives the refusal, not a retry', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    h.fake.failNext('brains.audience.update', { status: 403 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "You can't change who has access to this brain.",
    );
  });

  test('when making the brain private is blocked, the message says the brain needs a fix', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    h.fake.failNext('brains.audience.update', {
      status: 409,
      data: { reason: 'brain_access_blocked', retryable: false },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Access to this brain can't change until we fix a problem with it.",
    );
  });

  test('when the workspace changed since the dialog opened, the message says the list changed', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    h.fake.failNext('brains.audience.update', {
      status: 412,
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    await keep(h, dialog, 'Cy', 'Viewer');
    expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Viewer, role for Cy');
    expect(within(dialog).getByRole('button', { name: 'Make private' })).toBeDisabled();
    expect(h.fake.brains.get(BRAIN_ID)?.brain.audience).toBe('team');
  });

  test('retrying a failed preview refresh keeps the roles chosen in Make private', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.people.push({ ...DEE, role: null });
    h.fake.failNext('brains.audience.get', { status: 500 });
    const save = within(dialog).getByRole('button', { name: 'Make private' });
    await h.user.click(save);
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(save).toBeDisabled();
    await h.user.click(retry);
    await within(dialog).findByText('1 person will lose access');
    expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Editor, role for Cy');
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(1);
    await h.user.click(save);
    await vi.waitFor(() => expect(state.brain.audience).toBe('restricted'));
    expect(state.people.find((person) => person.userId === CY.userId)?.role).toBe('editor');
  });

  test('when the people in the workspace cannot be read, the dialog does not ask to pick a role', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    h.fake.failEvery('workspaces.members.list', { status: 500 });
    const dialog = await openMakePrivate(h);
    expect(
      await within(dialog).findByText("Couldn't load the people in this workspace."),
    ).toBeTruthy();
    expect(dialog.textContent).toContain('1 person will lose access');
    expect(dialog.textContent).not.toContain('Pick a role to keep someone.');
  });

  test('keeping everyone says no one will lose access', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Viewer');
    await keep(h, dialog, 'Dee', 'Editor');
    expect(await within(dialog).findByText('No one will lose access')).toBeTruthy();
    expect(dialog.textContent).toContain('Pick a role to keep someone.');
    expect(dialog.textContent).not.toContain("They aren't added to this brain.");
  });

  test('the Owner note shows only while someone is set to Owner', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    const note = "Owners can manage the brain's Owners, change who can open it and delete it.";
    await within(dialog).findByText('2 people will lose access');
    expect(dialog.textContent).not.toContain(note);
    await keep(h, dialog, 'Cy', 'Owner');
    await vi.waitFor(() => expect(dialog.textContent).toContain(note));
    await keep(h, dialog, 'Cy', 'No access');
    await vi.waitFor(() => expect(dialog.textContent).not.toContain(note));
    expect(within(dialog).getByText('2 people will lose access')).toBeTruthy();
  });

  test('a long list of people who lose access scrolls inside its frame', async () => {
    const many = Array.from({ length: 12 }, (_, index) => {
      const label = `Person ${String(index + 1).padStart(2, '0')}`;
      return {
        userId: `user_many_${String(index).padStart(2, '0')}`.padEnd(34, '0'),
        name: label,
        email: `person${index + 1}@acme.test`,
        workspaceIds: [WORKSPACE_ID],
        role: null,
      };
    });
    const h = mountPeople(docs({ people: many }));
    const dialog = await openMakePrivate(h);
    expect(await within(dialog).findByText('12 people will lose access')).toBeTruthy();
    const table = await within(dialog).findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(13);
    const frame = scrollingAncestor(table);
    const [, firstPerson] = within(table).getAllByRole('row');
    expect(frame.clientHeight).toBeLessThan(frame.scrollHeight);
    expect(frame.clientHeight).toBeLessThan((firstPerson?.offsetHeight ?? 0) * 6);
    expect(frame.clientHeight).toBeGreaterThan((firstPerson?.offsetHeight ?? 0) * 4);
  });

  test('on a short window a long list keeps the title and buttons in view, with one scrolling area', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1024, 480);
    const many = Array.from({ length: 12 }, (_, index) => ({
      userId: `user_many_${String(index).padStart(2, '0')}`.padEnd(34, '0'),
      name: `Person ${String(index + 1).padStart(2, '0')}`,
      email: `person${index + 1}@acme.test`,
      workspaceIds: [WORKSPACE_ID],
      role: null,
    }));
    const h = mountPeople(docs({ people: many }));
    const dialog = await openMakePrivate(h);
    const table = await within(dialog).findByRole('table');
    const popup = dialog.getBoundingClientRect();
    expect(popup.bottom).toBeLessThanOrEqual(window.innerHeight);
    for (const control of [
      within(dialog).getByRole('heading', { name: 'Make Docs private?' }),
      within(dialog).getByRole('button', { name: 'Cancel' }),
      within(dialog).getByRole('button', { name: 'Make private' }),
    ]) {
      const box = control.getBoundingClientRect();
      expect(box.top).toBeGreaterThanOrEqual(popup.top);
      expect(box.bottom).toBeLessThanOrEqual(popup.bottom);
    }
    const note = within(dialog).getByText(/stay shared\.$/);
    expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      within(dialog).getByRole('button', { name: 'Cancel' }).getBoundingClientRect().top,
    );
    const list = scrollingAncestor(table);
    expect(scrolls(list)).toBe(true);
    const [, firstPerson] = within(table).getAllByRole('row');
    expect(list.clientHeight).toBeGreaterThanOrEqual(firstPerson?.offsetHeight ?? 0);
    const scrollers = [...dialog.querySelectorAll('*')].filter(
      (element) => getComputedStyle(element).overflowY === 'auto' && scrolls(element),
    );
    expect(scrollers).toEqual([list]);
  });

  test('on a desktop window Make private shows each long name and email in full beside its whole role picker', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1280, 800);
    const h = mountPeople(docs({ people: LONG_PEOPLE }));
    const dialog = await openMakePrivate(h);
    await within(dialog).findByRole('table');
    for (const person of LONG_PEOPLE) {
      expect(await fitsWhole(within(dialog).getByText(person.name))).toBe(true);
      expect(await fitsWhole(within(dialog).getByText(person.email))).toBe(true);
      expect(await shownWhole(await keepRoleButton(dialog, person.name), dialog)).toBe(true);
    }
  });

  test('on a phone a long email wraps in full beside the role picker', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(360, 740);
    const wordy = {
      ...LONG_PEOPLE[0],
      email: 'reviewer-with-a-very-long-address-for-tests@long-mail.example',
    };
    const h = mountPeople(docs({ people: [wordy] }));
    const dialog = await openMakePrivate(h);
    await within(dialog).findByRole('table');
    expect(dialog.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    const email = within(dialog).getByText(wordy.email);
    expect(await fitsWhole(email)).toBe(true);
    const { left, right, width, height } = email.getBoundingClientRect();
    expect(Math.min(width, height)).toBeGreaterThan(0);
    expect(left).toBeGreaterThanOrEqual(dialog.getBoundingClientRect().left);
    expect(right).toBeLessThanOrEqual(dialog.getBoundingClientRect().right);
    expect(await shownWhole(await keepRoleButton(dialog, wordy.name), dialog)).toBe(true);
  });

  test('cancelling Make private keeps the brain open to everyone', async () => {
    const h = mountPeople(docs({ people: [{ ...ALEX, role: 'editor' }] }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Only people added/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Docs private?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(0);
    expect((await generalAccess()).textContent).toContain('Everyone in Acme');
  });

  test('a Viewer sees no role menus or Invite people, and keeps Leave brain on their own row', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        role: 'viewer',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'editor' },
        ],
      }),
    );
    expect(await screen.findByText('Alex')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Invite people' })).toBeNull();
    expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull();
    expect(screen.queryByRole('button', { name: roleName('Bea') })).toBeNull();
    const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    expect(within(menu).queryAllByRole('menuitemradio')).toHaveLength(0);
    expect(within(menu).getByRole('menuitem', { name: 'Leave brain' })).toBeTruthy();
  });

  test.each([
    { audience: 'team', heading: 'People with direct access' },
    { audience: 'restricted', heading: 'People with access' },
  ] as const)('a $audience brain titles its list $heading', async ({ audience, heading }) => {
    mountPeople(docs({ audience, people: [{ ...ALEX, role: 'editor' }] }));
    expect(await screen.findByRole('heading', { name: heading })).toBeTruthy();
    expect(screen.getByRole('table', { name: heading })).toBeTruthy();
  });

  test('Invite people opens with the list showing, so people can be browsed', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...ALEX, role: 'editor' },
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    await openInvite(h);
    await vi.waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        expect.stringContaining('Bea'),
        expect.stringContaining('Cy'),
        expect.stringContaining('Alex'),
      ]),
    );
    const alex = screen.getByRole('option', { name: /Alex/ });
    expect(alex.textContent).toContain('Editor');
    expect(alex.getAttribute('aria-disabled')).toBe('true');
    expect(
      screen.queryByRole('option', { name: new RegExp(SETTINGS_API_ACCOUNT.name) }),
    ).toBeNull();
  });

  test('searching narrows the list by name or email, and says when nobody matches', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    await h.user.type(field, 'cy@acme');
    await vi.waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        expect.stringContaining('Cy'),
      ]),
    );
    await h.user.clear(field);
    await h.user.type(field, 'BEA');
    await vi.waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        expect.stringContaining('Bea'),
      ]),
    );
    await h.user.clear(field);
    await h.user.type(field, 'zed');
    expect(
      await screen.findByText(
        (_, el) =>
          el?.getAttribute('role') === 'status' && el.textContent === 'No one in Acme matches.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('option')).toBeNull();
  });

  test('a failed background read leaves an unsent invitation and its chosen role intact', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await chooseRole(h, dialog, 'Bea', 'Editor');
    await failMembersRefresh(h);
    const invite = within(dialog).getByRole('button', { name: 'Invite 1 person' });
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(invite).toBeDisabled();
    await h.user.click(retry);
    await vi.waitFor(() => expect(invite).toBeEnabled());
    expect(within(dialog).getByRole('combobox', { name: 'Role for Bea' })).toHaveTextContent(
      'Editor',
    );
    expect(sent(h.fake, 'brains.members.add')).toHaveLength(0);
  });

  test('Invite adds everyone chosen in one change, with the chosen role', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    expect(within(dialog).getByRole('button', { name: 'Invite', hidden: true })).toHaveProperty(
      'disabled',
      true,
    );
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    await chooseRole(h, dialog, 'Bea', 'Editor');
    await chooseRole(h, dialog, 'Cy', 'Editor');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
        expect.objectContaining({
          members: [
            { userId: BEA.userId, role: 'editor' },
            { userId: CY.userId, role: 'editor' },
          ],
        }),
      ]),
    );
    expect(await screen.findByText('Invited 2 people')).toBeTruthy();
    expect((await roleButton('Bea')).textContent).toContain('Editor');
    expect((await roleButton('Cy')).textContent).toContain('Editor');
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Docs' })).toBeNull(),
    );
  });

  test('inviting one person names them in the toast, and Enter on an empty field sends', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await h.user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Invited Bea' })).toBeTruthy();
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
    ]);
  });

  test('Escape closes the list first and keeps the dialog open', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await screen.findByRole('option', { name: /Bea/ });
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(dialog.isConnected).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Invite people to Docs' })).toBeTruthy();
  });

  test('Escape after picking closes the invite dialog without clearing people', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    expect(await screen.findByRole('listbox', { hidden: true })).toBeTruthy();
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove Cy' })).toBeTruthy();
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    await vi.waitFor(() => expect(field.getAttribute('aria-expanded')).toBe('false'));
    await vi.waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());

    await h.user.keyboard('{Escape}');

    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Docs' })).toBeNull(),
    );
    expect(sent(h.fake, 'brains.members.add')).toHaveLength(0);
  });

  test('Escape while searching closes the invite list before the dialog', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    await h.user.type(field, 'Cy');
    await screen.findByRole('option', { name: /Cy/ });

    await h.user.keyboard('{Escape}');

    await vi.waitFor(() => expect(field.getAttribute('aria-expanded')).toBe('false'));
    await vi.waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Invite people to Docs' })).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();

    await h.user.keyboard('{Escape}');

    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Docs' })).toBeNull(),
    );
    expect(sent(h.fake, 'brains.members.add')).toHaveLength(0);
  });

  test('someone who has left the workspace is named, and everyone chosen stays chosen', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    h.fake.failNext('brains.members.add', {
      status: 409,
      data: { reason: 'members_ineligible', retryable: false, userIds: [CY.userId] },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Cy is no longer in Acme. Remove them and try again.',
    );
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove Cy' })).toBeTruthy();
  });

  test('the Role menu, by keyboard or mouse, leaves the people list closed and the chips alone', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await h.user.tab();
    const roleChoice = within(dialog).getByRole('combobox', { name: 'Role for Bea' });
    expect(document.activeElement).toBe(roleChoice);
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await h.user.keyboard('{Enter}');
    await screen.findByRole('option', { name: 'Owner' });
    expect(screen.queryByRole('option', { name: /Cy/ })).toBeNull();
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Invite people to Docs' })).toBeTruthy();

    await h.user.keyboard('{Enter}');
    await screen.findByRole('option', { name: 'Editor' });
    const viewerOption = screen.getByRole('option', { name: 'Viewer' });
    await vi.waitFor(() => expect(document.activeElement).toBe(viewerOption));
    await h.user.keyboard('{ArrowDown}{Enter}');
    await vi.waitFor(() => expect(roleChoice.textContent).toContain('Editor'));
    expect(screen.queryByRole('option', { name: /Cy/ })).toBeNull();
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await chooseRole(h, dialog, 'Bea', 'Viewer');
    await vi.waitFor(() => expect(roleChoice.textContent).toContain('Viewer'));
    expect(screen.queryByRole('option', { name: /Cy/ })).toBeNull();
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();

    await h.user.click(within(dialog).getByRole('combobox', { name: /Add (people|more)/ }));
    expect(await screen.findByRole('option', { name: /Cy/ })).toBeTruthy();
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
        expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
      ]),
    );
  });

  test('Enter with the list open never sends: it closes the list or adds the highlighted person', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    await h.user.keyboard('Bea');
    await vi.waitFor(() => expect(field.getAttribute('aria-activedescendant')).not.toBeNull());
    await h.user.keyboard('{Enter}');
    await within(dialog).findByRole('button', { name: 'Remove Bea' });

    await h.user.tab();
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    await h.user.tab({ shift: true });
    await screen.findByRole('option', { name: /Cy/ });
    expect(field.getAttribute('aria-activedescendant')).toBeNull();

    const requestFrame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    const heldFrames = new Map<number, FrameRequestCallback>();
    let deliveryFrame: number | undefined;
    const pauseFrames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const handle = requestFrame(() => {});
      cancelFrame(handle);
      heldFrames.set(handle, callback);
      return handle;
    });
    const pauseCancellation = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((handle) => {
        if (!heldFrames.delete(handle)) cancelFrame(handle);
      });
    const disposeHeldFrames = () => {
      heldFrames.clear();
      pauseCancellation.mockRestore();
    };
    onTestFinished(() => {
      pauseFrames.mockRestore();
      if (deliveryFrame !== undefined) cancelFrame(deliveryFrame);
      disposeHeldFrames();
    });
    await new Promise<void>((resolve) => {
      requestFrame(() => resolve());
    });

    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(heldFrames.size).toBeGreaterThan(0);

    await h.user.keyboard('{ArrowDown}');
    const cy = await screen.findByRole('option', { name: /Cy/ });
    expect(cy.id).not.toBe('');
    await vi.waitFor(() => expect(field.getAttribute('aria-activedescendant')).toBe(cy.id));
    pauseFrames.mockRestore();
    deliveryFrame = requestFrame((timestamp) => {
      deliveryFrame = undefined;
      try {
        for (const [handle, callback] of heldFrames) {
          heldFrames.delete(handle);
          callback(timestamp);
        }
      } finally {
        disposeHeldFrames();
      }
    });

    await h.user.keyboard('{Enter}');
    await within(dialog).findByRole('button', { name: 'Remove Cy' });
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await h.user.keyboard('{Enter}');
    await screen.findByText('Invited 2 people');
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({
        members: [
          { userId: BEA.userId, role: 'viewer' },
          { userId: CY.userId, role: 'viewer' },
        ],
      }),
    ]);
  });

  test('a refreshed member list leaves focus where the person moved it and the list closed', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await h.user.tab();
    const roleChoice = within(dialog).getByRole('combobox', { name: 'Role for Bea' });
    expect(document.activeElement).toBe(roleChoice);
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    const { queryKey } = workspaceActiveMembersReadOptions(async () => h.host, SCOPE);
    await act(async () => {
      h.queries.setQueryData(queryKey, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              items: [
                ...current.items,
                {
                  userId: CY.userId,
                  name: CY.name,
                  email: CY.email,
                  image: null,
                  role: 'member' as const,
                  status: 'active' as const,
                  removedAt: null,
                  createdAt: '2026-11-01T00:00:00.000Z',
                  updatedAt: '2026-11-01T00:00:00.000Z',
                  capabilities: {
                    changeRole: {
                      allowed: false,
                      reasons: ['insufficient_role'],
                      assignableRoles: [],
                    },
                    remove: { allowed: false, reasons: ['insufficient_role'] },
                  },
                },
              ],
            },
      );
      await new Promise<void>((resolve) => notifyManager.schedule(resolve));
    });

    expect(document.activeElement).toBe(roleChoice);
    expect(screen.queryByRole('option')).toBeNull();

    await h.user.click(within(dialog).getByRole('combobox', { name: PEOPLE_FIELD }));
    expect(await screen.findByRole('option', { name: /Cy/ })).toBeTruthy();
  });

  test.each([
    { audience: 'restricted', role: 'owner', roles: ['Viewer', 'Editor', 'Owner'] },
    { audience: 'team', role: 'owner', roles: ['Viewer', 'Editor', 'Owner'] },
    { audience: 'restricted', role: 'editor', roles: ['Viewer', 'Editor'] },
    { audience: 'team', role: 'editor', roles: [] },
  ] as const)(
    'Invite people in a $audience brain lets an $role choose $roles',
    async ({ audience, role, roles }) => {
      const h = mountPeople(docs({ audience, role, people: [{ ...BEA, role: null }] }));
      const dialog = await openInvite(h);
      await pick(h, dialog, 'Bea');
      await vi.waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));
      const roleChoice = within(dialog).queryByRole('combobox', { name: 'Role for Bea' });
      if (roles.length === 0) {
        expect(roleChoice).toBeNull();
        expect(within(dialog).getByText('Editor')).toBeTruthy();
        return;
      }
      if (roleChoice === null) throw new Error('Invite people shows no Role choice');
      await h.user.click(roleChoice);
      await vi.waitFor(() =>
        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(roles),
      );
      expect(
        screen.getByRole('option', { name: 'Viewer' }).getAttribute('aria-disabled') === 'true',
      ).toBe(audience === 'team');
      expect(roleChoice.getAttribute('aria-describedby') !== null).toBe(audience === 'team');
      if (audience === 'team')
        expect(
          document.getElementById(roleChoice.getAttribute('aria-describedby') ?? '')?.textContent,
        ).toBe('Everyone in Acme can edit this brain, so Viewer has no effect right now.');
    },
  );

  test.each([
    { audience: 'restricted', opens: true },
    { audience: 'team', opens: false },
  ] as const)(
    'inviting one person to a $audience brain as an Owner asks first, and cancelling keeps them chosen',
    async ({ audience, opens }) => {
      const h = mountPeople(docs({ audience, people: [{ ...BEA, role: null }] }));
      const dialog = await openInvite(h);
      await pick(h, dialog, 'Bea');
      await chooseRole(h, dialog, 'Bea', 'Owner');
      await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
      const cancelled = await screen.findByRole('alertdialog', {
        name: 'Make Bea an Owner of Docs?',
      });
      await h.user.click(within(cancelled).getByRole('button', { name: 'Cancel' }));
      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(sent(h.fake, 'brains.members.add')).toEqual([]);
      expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();

      await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
      const asked = await screen.findByRole('alertdialog', { name: 'Make Bea an Owner of Docs?' });
      expect(asked.textContent?.includes('Bea will also be able to open it.')).toBe(opens);
      await h.user.click(within(asked).getByRole('button', { name: 'Make Owner' }));

      expect(
        await screen.findByRole('dialog', { name: 'Bea is now an Owner of Docs' }),
      ).toBeTruthy();
      expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
        expect.objectContaining({ members: [{ userId: BEA.userId, role: 'owner' }] }),
      ]);
      await vi.waitFor(async () =>
        expect((await roleButton('Bea')).textContent).toContain('Owner'),
      );
    },
  );

  test('inviting several Owners names all of them in the confirmation', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    await chooseRole(h, dialog, 'Bea', 'Owner');
    await chooseRole(h, dialog, 'Cy', 'Owner');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    const asked = await screen.findByRole('alertdialog', {
      name: 'Make Bea and Cy Owners of Docs?',
    });
    expect(asked.textContent).toContain("They'll also be able to open it.");
    await h.user.click(within(asked).getByRole('button', { name: 'Make Owners' }));
    expect(
      await screen.findByRole('dialog', { name: 'Bea and Cy are now Owners of Docs' }),
    ).toBeTruthy();
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({
        members: [
          { userId: BEA.userId, role: 'owner' },
          { userId: CY.userId, role: 'owner' },
        ],
      }),
    ]);
  });

  test('an Owner makes someone an Owner with a member update, only once they confirm', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    const cancelled = await openRoleMenu(h, 'Alex');
    await h.user.click(within(cancelled).getByRole('menuitemradio', { name: 'Owner' }));
    const asked = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    await h.user.click(within(asked).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent(h.fake, 'brains.members.update')).toEqual([]);
    const menu = await openRoleMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Owner' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    expect(dialog.textContent).toContain('You stay an Owner.');
    expect(dialog.textContent).not.toContain('Alex will also be able to open it.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Make Owner' }));
    expect(
      await screen.findByRole('dialog', { name: 'Alex is now an Owner of Docs' }),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(
        sent(h.fake, 'brains.members.update').map(({ params, body }) => [params.userId, body]),
      ).toEqual([[ALEX.userId, { role: 'owner', roleVersion: '1' }]]),
    );
    await vi.waitFor(async () => expect((await roleButton('Alex')).textContent).toContain('Owner'));
  });

  test('an Owner demotes another Owner with a member update', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const menu = await openRoleMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await vi.waitFor(() =>
      expect(
        sent(h.fake, 'brains.members.update').map(({ params, body }) => [params.userId, body]),
      ).toEqual([[ALEX.userId, { role: 'editor', roleVersion: '1' }]]),
    );
    await vi.waitFor(async () =>
      expect((await roleButton('Alex')).textContent).toContain('Editor'),
    );
  });

  test('an Owner who is not the last one demotes themselves after confirming', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const menu = await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Viewer' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Viewer?' });
    expect(sent(h.fake, 'brains.members.update')).toEqual([]);
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));
    await vi.waitFor(() =>
      expect(
        sent(h.fake, 'brains.members.update').map(({ params, body }) => [params.userId, body]),
      ).toEqual([[SETTINGS_API_ACCOUNT.userId, { role: 'viewer', roleVersion: '1' }]]),
    );
    const ownRow = await screen.findByRole('row', { name: /Sam/ });
    expect(await within(ownRow).findByText('Viewer')).toBeTruthy();
    expect(
      within(ownRow).queryByRole('button', { name: roleName(SETTINGS_API_ACCOUNT.name) }),
    ).toBeNull();
  });

  test('removing an Owner sends a member removal and drops the row', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const menu = await openActionsMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Alex from Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await vi.waitFor(() =>
      expect(
        sent(h.fake, 'brains.members.remove').map(({ params }) => [
          params.userId,
          params.roleVersion,
        ]),
      ).toEqual([[ALEX.userId, '1']]),
    );
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Alex'))).toBe(false));
  });

  test('a stale Owner change requires reopening the confirmation with the new role version', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    const menu = await openRoleMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Owner' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleVersions.set(ALEX.userId, 2);
    state.people = [{ ...ALEX, role: 'viewer' }];
    await h.user.click(within(dialog).getByRole('button', { name: 'Make Owner' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    expect(within(dialog).getByRole('button', { name: 'Make Owner' })).toBeDisabled();
    expect(sent(h.fake, 'brains.members.update').map(({ body }) => body)).toEqual([
      { role: 'owner', roleVersion: '1' },
    ]);
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Viewer, role for Alex' });
    const refreshed = await openRoleMenu(h, 'Alex');
    await h.user.click(within(refreshed).getByRole('menuitemradio', { name: 'Owner' }));
    const review = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    await h.user.click(within(review).getByRole('button', { name: 'Make Owner' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.update').map(({ body }) => body)).toEqual([
        { role: 'owner', roleVersion: '1' },
        { role: 'owner', roleVersion: '2' },
      ]),
    );
  });

  test('when the member refresh after a stale change fails, retry reads the list before another change', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleVersions.set(BEA.userId, 2);
    h.fake.failNext('brains.members.list', { status: 500 });
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    const retry = await screen.findByRole('button', { name: 'Try again' });
    const stale = await openRoleMenu(h, 'Bea');
    expect(menuItemDisabled(within(stale).getByRole('menuitemradio', { name: 'Editor' }))).toBe(
      true,
    );
    await h.user.keyboard('{Escape}');
    await h.user.click(retry);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'People with access' }),
      ),
    );
    const current = await openRoleMenu(h, 'Bea');
    await h.user.click(within(current).getByRole('menuitemradio', { name: 'Editor' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.update').map(({ body }) => body)).toEqual([
        { role: 'editor', roleVersion: '1' },
        { role: 'editor', roleVersion: '2' },
      ]),
    );
  });

  test('removing someone whose role is already gone says the list changed and keeps you on the page', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }),
      lostAccess,
    );
    const menu = await openActionsMenu(h, 'Bea');
    h.fake.failNext('brains.members.remove', { status: 404 });
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    expect(lostAccess).not.toHaveBeenCalled();
  });

  test('a removal whose answer was lost is confirmed from the member list', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    h.fake.failNext('brains.members.remove', { answer: 'none', applied: true });
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('dialog', { name: 'Bea removed' })).toBeTruthy();
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false));
  });

  test('a Workspace access change on an audience that has since changed keeps the dialog open and is not sent again', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    h.fake.failNext('brains.audience.update', {
      status: 412,
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Open to everyone' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    expect(within(dialog).getByRole('button', { name: 'Open to everyone' })).toBeDisabled();
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(1);
  });

  test.each([
    {
      action: 'Open to everyone',
      audience: 'restricted',
      option: /Everyone in Acme/,
      waiting: 'brains.get',
    },
    {
      action: 'Make private',
      audience: 'team',
      option: /Only people added/,
      waiting: 'workspaces.members.list',
    },
  ] as const)(
    '$action waits for every read on retry even with a valid preview',
    async ({ action, audience, option, waiting }) => {
      const h = mountPeople(docs({ audience, people: [{ ...CY, role: null }] }));
      await h.user.click(await generalAccess());
      await h.user.click(await screen.findByRole('option', { name: option }));
      const dialog = await screen.findByRole('alertdialog');
      if (action === 'Make private') await keep(h, dialog, 'Cy', 'Editor');
      const save = within(dialog).getByRole('button', { name: action });
      expect(save).toBeEnabled();

      await failMembersRefresh(h);
      await within(dialog).findByText("Couldn't load people.");
      expect(save).toBeDisabled();
      const state = h.fake.brains.get(BRAIN_ID);
      if (state === undefined) throw new Error('Expected the Docs brain');
      state.people.push({ ...DEE, role: null });
      const retry = within(dialog).getByRole('button', { name: 'Try again' });
      const members = h.fake.hold('brains.members.list', { phase: 'request' });
      const held = h.fake.hold(waiting, { phase: 'request' });
      onTestFinished(() => members.release());
      onTestFinished(() => held.release());
      await h.user.click(retry);
      await members.reached;
      await vi.waitFor(() => expect(retry).toBeDisabled());
      members.release();
      await held.reached;
      await vi.waitFor(() => expect(h.queries.isFetching()).toBe(1));
      expect(save).toBeDisabled();
      held.release();
      await vi.waitFor(() => expect(save).toBeEnabled());
      expect(retry).not.toBeInTheDocument();
      await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      if (action === 'Make private') {
        expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Editor, role for Cy');
        expect(await keepRoleButton(dialog, 'Dee')).toBeEnabled();
      }
      expect(sent(h.fake, 'brains.audience.update')).toHaveLength(0);
    },
  );

  test('Open to everyone retries a failed preview read without resubmitting the change', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleVersions.set(SETTINGS_API_ACCOUNT.userId, 2);
    h.fake.failNext('brains.audience.get', { status: 500 });
    const open = within(dialog).getByRole('button', { name: 'Open to everyone' });
    await h.user.click(open);
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(open).toBeDisabled();
    await h.user.click(retry);
    await vi.waitFor(() => expect(open).toBeEnabled());
    expect(sent(h.fake, 'brains.audience.update')).toHaveLength(1);
    await h.user.click(open);
    await vi.waitFor(() => expect(state.brain.audience).toBe('team'));
  });

  test('the member list is read again from the start when it changed while it was paged', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    h.fake.failNext('brains.members.list', { status: 409 });
    expect(await roleButton('Bea')).toBeTruthy();
    expect(sent(h.fake, 'brains.members.list').length).toBeGreaterThanOrEqual(2);
  });

  test('a removal confirm ignores Escape while its change is being sent', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    const menu = await openActionsMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove from brain' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Bea from Docs?' });
    const answer = h.fake.hold('brains.members.remove');
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await answer.reached;
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog', { name: 'Remove Bea from Docs?' })).toBeTruthy();
    answer.release();
    expect(await screen.findByRole('dialog', { name: 'Bea removed' })).toBeTruthy();
  });
});

test('the brain people picker shows an email-named account once', async () => {
  const h = mountPeople(
    docs({
      audience: 'restricted',
      people: [{ ...BEA, name: BEA.email, role: null }],
    }),
  );
  await openInvite(h);
  const option = await screen.findByRole('option', { name: new RegExp(BEA.email) });
  expect(within(option).getAllByText(BEA.email)).toHaveLength(1);
});
