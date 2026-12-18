import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createShellRouter } from '@/cloud-web/router';
import { readShellQuery, shellQueries } from '@/cloud-web/shell-data';
import { TooltipProvider } from '@/components/ui/tooltip';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOptions,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import {
  ListedWorkspace,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { rememberLastWorkspace, rememberThisComputerAsLastPlace } from '@/lib/last-open-brain';
import { toast } from '@/lib/toast';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AccountWorkspacesSection } from './AccountWorkspacesSection';
import { WorkspaceMembersSection } from './WorkspaceMembersSection';

const YOU = SETTINGS_API_ACCOUNT.name;

type MemberSeed = NonNullable<SettingsApiWorkspaceSeed['members']>[number];

function person(userId: string, name: string, role: string): MemberSeed {
  return {
    userId,
    name,
    email: `${userId}@acme.test`,
    role,
    status: 'active',
    removedAt: null,
  };
}

const ME_AS = (role: string) => ({
  ...person(SETTINGS_API_ACCOUNT.id, YOU, role),
  email: SETTINGS_API_ACCOUNT.email,
});

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'admin',
  members: [ME_AS('admin'), person('user_olu', 'Olu Bello', 'owner')],
};

const ONLY_OWNER: SettingsApiWorkspaceSeed = {
  ...ACME,
  role: 'owner',
  members: [ME_AS('owner'), person('user_priya', 'Priya Rao', 'member')],
};

const CO_OWNER: SettingsApiWorkspaceSeed = {
  ...ACME,
  role: 'owner',
  members: [ME_AS('admin,owner'), person('user_olu', 'Olu Bello', 'owner')],
};

const HANDBOOK: SettingsApiBrainSeed = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'owner',
  createdAt: '2026-10-01T00:00:00.000Z',
};

const DOCS: SettingsApiWorkspaceSeed = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };

let installed: SettingsApiFake | undefined;

function installShellApis(options: SettingsApiOptions): SettingsApiFake {
  installNotificationsApi();
  return installSettingsApi(options);
}

afterEach(() => {
  toast.clearAll();
  const fake = installed;
  installed = undefined;
  if (fake === undefined) return;
  cleanup();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  fake.uninstall();
});

function leaveRequests(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'workspaces.leave');
}

function mountMembers(
  workspace: SettingsApiWorkspaceSeed,
  brains: readonly SettingsApiBrainSeed[] = [],
) {
  const harness = mountSettingsSection(
    ({ host }) => (
      <ListedWorkspace
        host={host}
        accountId={SETTINGS_API_ACCOUNT.id}
        workspaceId={workspace.workspaceId}
      >
        {(entry) => (
          <WorkspaceMembersSection
            host={host}
            scope={{
              layer: 'workspace',
              accountId: SETTINGS_API_ACCOUNT.id,
              workspaceId: workspace.workspaceId,
            }}
            entry={entry}
            location={workspace.name}
            companyDomain={null}
            open={() => undefined}
            left={() => undefined}
            unavailable={() => <div role="alert">unavailable</div>}
          />
        )}
      </ListedWorkspace>
    ),
    { workspaces: [workspace], brains },
  );
  return harness;
}

function mountAccount(
  workspace: SettingsApiWorkspaceSeed,
  brains: readonly SettingsApiBrainSeed[] = [],
) {
  return mountSettingsSection(
    ({ host }) => (
      <AccountWorkspacesSection
        host={host}
        scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
        left={() => undefined}
      />
    ),
    { workspaces: [workspace], brains },
  );
}

function openAddress(address: string) {
  const router = createShellRouter({
    clients: clients(),
    history: createMemoryHistory({ initialEntries: [address] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return router;
}

async function chooseLeave(user: Pick<typeof userEvent, 'click'>) {
  await user.click(page.getByRole('button', { name: `More actions for ${YOU}`, exact: true }));
  await user.click(page.getByRole('menuitem', { name: 'Leave workspace', exact: true }));
}

describe('leaving from your own Members row', () => {
  test('as the only Owner of the workspace, Leave workspace shows the reason and sends nothing', async () => {
    const h = mountMembers(ONLY_OWNER);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(dialog).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });

  test.each([
    { remaining: 'another workspace', workspaces: [ACME, DOCS], landing: '/docs' },
    { remaining: 'no workspace', workspaces: [ACME], landing: '/setup' },
  ])(
    'leaving takes you to the next workspace or setup, with focus on its heading, when $remaining remains',
    async ({ workspaces, landing }) => {
      installed = installShellApis({ workspaces });
      const router = openAddress('/acme/~/settings/members');
      await chooseLeave(userEvent);
      const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
      const setupRead = landing === '/setup' ? installed.hold('me.joinableWorkspaces.list') : null;
      if (setupRead !== null) onTestFinished(setupRead.release);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
      await waitFor(() => expect(router.state.location.pathname).toBe(landing));
      expect(leaveRequests(installed)).toHaveLength(1);
      if (setupRead !== null) {
        await setupRead.reached;
        await screen.findByTestId('setup-loading');
        setupRead.release();
        await screen.findByRole('heading', { level: 1, name: 'Create a workspace' });
      }
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
    },
  );
});

function everShown(text: string, router: ReturnType<typeof openAddress>, departed: string) {
  let shown = false;
  const observer = new MutationObserver(() => {
    const onDeparted = router.state.resolvedLocation?.pathname.startsWith(departed) ?? true;
    if (onDeparted && document.body.textContent?.includes(text)) shown = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return () => shown;
}

const HANDING_OVER: SettingsApiWorkspaceSeed = {
  ...CO_OWNER,
  members: [...(CO_OWNER.members ?? []), person('user_priya', 'Priya Rao', 'member')],
};

const ROADMAP: SettingsApiBrainSeed = {
  brainId: 'b000001f-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
  role: 'owner',
};

const HANDBOOK_WITH_PRIYA: SettingsApiBrainSeed = {
  ...HANDBOOK,
  people: [
    {
      userId: 'user_priya',
      name: 'Priya Rao',
      email: 'user_priya@acme.test',
      role: 'editor',
      workspaceIds: [ACME.workspaceId],
    },
  ],
};

function writesOf(fake: SettingsApiFake) {
  return fake.requests.flatMap((request) =>
    request.operation === 'brains.members.add' ||
    request.operation === 'brains.members.update' ||
    request.operation === 'workspaces.leave'
      ? [{ operation: request.operation, url: new URL(request.url).pathname, body: request.body }]
      : [],
  );
}

async function pick(
  h: ReturnType<typeof mountMembers>,
  dialog: HTMLElement,
  brain: string,
  query: string,
  name: string,
) {
  await h.user.type(
    within(dialog).getByRole('combobox', { name: `Choose an Owner for ${brain}` }),
    query,
  );
  await h.user.click(await screen.findByRole('option', { name: new RegExp(`^${name}`) }));
}

describe('choosing new Owners while leaving', () => {
  const brainListKey = settingsKeys(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId);

  async function pickerReady(dialog: HTMLElement, brain: string) {
    await waitFor(() =>
      expect(
        within(dialog).getByRole('combobox', { name: `Choose an Owner for ${brain}` }),
      ).toBeEnabled(),
    );
  }

  async function brainListCached(h: ReturnType<typeof mountMembers>) {
    await waitFor(() => expect(h.queries.getQueryData(brainListKey)).toBeDefined());
    await waitFor(() => expect(h.queries.isFetching({ queryKey: brainListKey })).toBe(0));
  }

  test('a failed brain list keeps Leave off and says so, and Try again loads the brains', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await brainListCached(h);
    const restore = h.fake.failEvery('brains.list', { status: 503 });
    onTestFinished(restore);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Loading brains')).toBeVisible();
    expect(
      await within(dialog).findByText("Brains couldn't be loaded.", {}, { timeout: 10_000 }),
    ).toBeVisible();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeDisabled();
    expect(leaveRequests(h.fake)).toHaveLength(0);

    restore();
    const retried = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(retried.release);
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await retried.reached;
    expect(await within(dialog).findByText('Loading brains')).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    retried.release();

    expect(await within(dialog).findByText('Brains loaded')).toBeVisible();
    await pickerReady(dialog, 'Handbook');
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    expect(within(dialog).queryByText("Brains couldn't be loaded.")).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
  });

  test('a brain list read that was cancelled and never restarted offers Try again instead of loading forever', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await brainListCached(h);
    const opening = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(opening.release);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog');
    await opening.reached;
    expect(await within(dialog).findByText('Loading brains')).toBeVisible();

    await h.queries.cancelQueries({ queryKey: brainListKey, exact: true });

    expect(await within(dialog).findByText("Brains couldn't be loaded.")).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeDisabled();
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByText('Brains loaded')).toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });

  test('a change made only in the cache does not count as reading the brain list', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await brainListCached(h);
    const opening = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(opening.release);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog');
    await opening.reached;
    await pickerReady(dialog, 'Handbook');
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const leave = within(dialog).getByRole('button', { name: 'Leave Acme' });
    expect(leave).toBeDisabled();

    h.queries.setQueryData(
      brainListKey,
      (listed: { items: { name: string }[] } | undefined) =>
        listed && {
          ...listed,
          items: listed.items.map((brain) => ({ ...brain, name: 'Playbook' })),
        },
    );

    expect(await within(dialog).findByText('Playbook')).toBeVisible();
    expect(within(dialog).getByText('Loading brains')).toBeVisible();
    expect(leave).toBeDisabled();

    opening.release();
    await waitFor(() => expect(leave).toBeEnabled());
  });

  test('the leave refusal supplies a brain the list does not show', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    h.fake.replaceEveryAnswer('brains.list', { items: [], nextCursor: null });
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: 'Leave Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    const refused = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(
      await within(refused).findByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test('each brain you own alone gets a new Owner before you leave: people already in it are promoted, others are added', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA, ROADMAP]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(dialog).toHaveAccessibleDescription(
      'First, choose a new Owner for each brain you own alone.',
    );
    const leave = within(dialog).getByRole('button', { name: 'Leave Acme' });
    expect(leave).toBeDisabled();

    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    expect(leave).toBeDisabled();
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    expect(leave).toBeEnabled();
    expect(writesOf(h.fake)).toEqual([]);

    await h.user.click(leave);

    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(writesOf(h.fake)).toEqual([
      {
        operation: 'brains.members.update',
        url: '/v1/brains/b0000019-0000-4000-8000-000000000000/members/user_priya',
        body: expect.objectContaining({ role: 'owner' }),
      },
      {
        operation: 'brains.members.add',
        url: '/v1/brains/b000001f-0000-4000-8000-000000000000/members',
        body: expect.objectContaining({ members: [{ userId: 'user_olu', role: 'owner' }] }),
      },
      {
        operation: 'workspaces.leave',
        url: '/v1/workspaces/ws_acme/leave',
        body: undefined,
      },
    ]);
  });

  test('the picker offers the workspace members but not you, and Undo takes a pick back', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await h.user.click(
      within(dialog).getByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    );
    const offered = (await screen.findAllByRole('option')).map((option) => option.textContent);
    expect(offered.some((text) => text?.includes('Olu Bello'))).toBe(true);
    expect(offered.some((text) => text?.includes('Priya Rao'))).toBe(true);
    expect(offered.some((text) => text?.includes(YOU))).toBe(false);
    await h.user.click(await screen.findByRole('option', { name: /^Olu Bello/ }));
    const leave = within(dialog).getByRole('button', { name: 'Leave Acme' });
    expect(leave).toBeEnabled();
    expect(
      within(dialog).getByRole('button', { name: 'Undo Olu Bello as the new Owner of Handbook' }),
    ).toHaveFocus();

    await h.user.click(
      within(dialog).getByRole('button', { name: 'Undo Olu Bello as the new Owner of Handbook' }),
    );

    expect(leave).toBeDisabled();
    expect(
      within(dialog).getByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toHaveFocus();
  });

  test('Cancel closes the dialog and changes nothing, even with every brain picked', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writesOf(h.fake)).toEqual([]);
  });

  test('a brain that gained another Owner since the dialog read it gets no new Owner', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    const handbook = h.fake.brains.get(HANDBOOK.brainId);
    if (handbook === undefined) throw new Error('The seeded brain must exist');
    handbook.people = [
      ...handbook.people,
      {
        userId: 'user_olu',
        name: 'Olu Bello',
        email: 'user_olu@acme.test',
        role: 'owner',
        workspaceIds: [ACME.workspaceId],
      },
    ];

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));

    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(writesOf(h.fake)).toEqual([
      {
        operation: 'workspaces.leave',
        url: '/v1/workspaces/ws_acme/leave',
        body: undefined,
      },
    ]);
  });

  test('a new Owner that cannot be made stops the leave and says which brain it was', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    h.fake.failNext('brains.members.add', { status: 403 });

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't change the Owner of Handbook. Your access has changed.",
    );
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });
});

describe('recovering an ownership handover', () => {
  test('long workspace names keep the title and both footer actions inside the dialog', async () => {
    const name = `LongWorkspace${'abcdefghijklmno'.repeat(4)}`;
    const h = mountMembers({ ...HANDING_OVER, name }, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: `You can't leave ${name} yet` });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const title = within(dialog).getByRole('heading');
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    const leave = within(dialog).getByRole('button', { name: `Leave ${name}` });
    await waitFor(() => {
      const bounds = dialog.getBoundingClientRect();
      expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
      expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
      for (const action of [cancel, leave]) {
        const box = action.getBoundingClientRect();
        expect(box.left).toBeGreaterThanOrEqual(bounds.left);
        expect(box.right).toBeLessThanOrEqual(bounds.right);
        expect(box.top).toBeGreaterThanOrEqual(bounds.top);
        expect(box.bottom).toBeLessThanOrEqual(bounds.bottom);
      }
    });
    await h.user.click(cancel);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writesOf(h.fake)).toEqual([]);
  });

  test('loading people is distinct from an empty directory', async () => {
    const h = mountAccount(HANDING_OVER, [HANDBOOK]);
    const leaveButton = await screen.findByRole('button', { name: 'Leave Acme' });
    const loading = h.fake.hold('workspaces.members.list');
    onTestFinished(loading.release);
    await h.user.click(leaveButton);
    await loading.reached;
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(within(dialog).getByText('Loading people')).toBeVisible();
    expect(
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent),
    ).toContain('Loading people');
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeDisabled();
    loading.release();
    await waitFor(() => expect(within(dialog).getByRole('combobox')).toBeEnabled());
  });

  test('a failed directory can be retried without losing the Leave dialog', async () => {
    const h = mountAccount(HANDING_OVER, [HANDBOOK]);
    const leaveButton = await screen.findByRole('button', { name: 'Leave Acme' });
    const restore = h.fake.failEvery('workspaces.members.list', { status: 403 });
    onTestFinished(restore);
    await h.user.click(leaveButton);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      "Couldn't load people.",
    );
    restore();
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(within(dialog).getByRole('combobox')).toBeEnabled());
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeEnabled();
  });

  test('an unrelated member role change requires no retry during an ownership handover', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    const writing = h.fake.hold('brains.members.update', { phase: 'request' });
    onTestFinished(writing.release);
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    const brain = h.fake.brains.get(HANDBOOK.brainId);
    if (brain === undefined) throw new Error('The seeded brain must exist');
    brain.roleRevisions.set('user_other', 42);
    writing.release();
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(brain.people.find((person) => person.userId === 'user_priya')?.role).toBe('owner');
    expect(
      writesOf(h.fake).filter((request) => request.operation === 'brains.members.update'),
    ).toHaveLength(1);
  });

  test('a lost handover answer is read back and the leave continues', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    h.fake.failNext('brains.members.add', { answer: 'none', applied: true });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test('a lost handover answer the roster settles still leaves when a later roster read fails', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    h.fake.failNext('brains.members.add', { answer: 'none', applied: true });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    const settling = h.fake.hold('brains.members.list');
    onTestFinished(settling.release);
    writing.release();
    await settling.reached;
    onTestFinished(h.fake.failEvery('brains.members.list', { status: 503 }));
    settling.release();
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test('a handover the roster settled is still named as saved when the roster cannot be read again', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    const disclosure = within(dialog).getByRole('status');
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    h.fake.failNext('brains.members.add', { answer: 'none', applied: true });
    h.fake.failNext('workspaces.leave', {
      status: 409,
      data: { reason: 'busy', retryable: true },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    const settling = h.fake.hold('brains.members.list');
    onTestFinished(settling.release);
    writing.release();
    await settling.reached;
    onTestFinished(h.fake.failEvery('brains.members.list', { status: 503 }));
    settling.release();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't leave Acme. Try again.",
    );
    expect(disclosure).toHaveTextContent(
      "New Owners were saved for Handbook. Closing this won't undo those changes.",
    );
  });

  test('a handover whose answer was lost after it committed is named as saved when the leave is then refused', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    const disclosure = within(dialog).getByRole('status');
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    h.fake.failNext('brains.members.add', { answer: 'none', applied: true });
    h.fake.failNext('workspaces.leave', {
      status: 409,
      data: { reason: 'busy', retryable: true },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't leave Acme. Try again.",
    );
    expect(disclosure).toHaveTextContent(
      "New Owners were saved for Handbook. Closing this won't undo those changes.",
    );
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test.each([
    {
      readBack: 'available',
      message: "Couldn't make Olu Bello an Owner of Handbook. You haven't left. Try again.",
    },
    {
      readBack: 'unavailable',
      message:
        "It isn't clear whether Olu Bello became an Owner of Handbook. You haven't left. Reload the page to check.",
    },
  ])(
    'an unanswered handover sends no leave when read-back is $readBack',
    async ({ readBack, message }) => {
      const h = mountMembers(HANDING_OVER, [HANDBOOK]);
      await chooseLeave(h.user);
      const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
      await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
      const writing = h.fake.hold('brains.members.add', { phase: 'request' });
      onTestFinished(writing.release);
      h.fake.failNext('brains.members.add', { answer: 'none', applied: false });
      await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
      await writing.reached;
      if (readBack === 'unavailable')
        onTestFinished(h.fake.failEvery('brains.members.list', { status: 503 }));
      writing.release();
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
      expect(leaveRequests(h.fake)).toHaveLength(0);
      expect(dialog).toBeVisible();
    },
  );

  test('an unanswered handover that finds someone else made Owner counts that Owner as the successor, without reporting the chosen Owner as saved', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    h.fake.failNext('brains.members.add', { answer: 'none', applied: false });
    h.fake.failNext('workspaces.leave', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    const handbook = h.fake.brains.get(HANDBOOK.brainId);
    if (handbook === undefined) throw new Error('The seeded brain must exist');
    handbook.people = [
      ...handbook.people,
      {
        userId: 'user_priya',
        name: 'Priya Rao',
        email: 'user_priya@acme.test',
        role: 'owner',
        workspaceIds: [ACME.workspaceId],
      },
    ];
    writing.release();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't leave Acme. Try again.",
    );
    expect(leaveRequests(h.fake)).toHaveLength(1);
    expect(within(dialog).queryByText(/New Owners were saved/)).toBeNull();
    await waitFor(() =>
      expect(
        within(dialog).queryByRole('combobox', { name: 'Choose an Owner for Handbook' }),
      ).toBeNull(),
    );
  });

  test('a co-owner the handover finds counts as the successor after another handover fails', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK, ROADMAP]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    const handbook = h.fake.brains.get(HANDBOOK.brainId);
    if (handbook === undefined) throw new Error('The seeded brain must exist');
    handbook.people = [
      ...handbook.people,
      {
        userId: 'user_priya',
        name: 'Priya Rao',
        email: 'user_priya@acme.test',
        role: 'owner',
        workspaceIds: [ACME.workspaceId],
      },
    ];
    onTestFinished(h.fake.failEvery('brains.list', { status: 503 }));
    h.fake.failNext('brains.members.add', { status: 503 });

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't make Olu Bello an Owner of Roadmap. You haven't left. Try again.",
    );
    expect(
      within(dialog).queryByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toBeNull();
    expect(within(dialog).queryByText('Handbook')).toBeNull();
    expect(within(dialog).queryByText(/New Owners were saved/)).toBeNull();
  });

  test('a brain that disappears during its handover reports changed access and sends no leave', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    h.fake.brains.delete(HANDBOOK.brainId);
    writing.release();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't change the Owner of Handbook. Your access has changed.",
    );
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });

  test('partial handovers are disclosed and retry only needs the remaining brain', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA, ROADMAP]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    const disclosure = within(dialog).getByRole('status');
    expect(disclosure).toBeEmptyDOMElement();
    expect(
      within(
        within(dialog).getByRole('list', { name: "Brains you're the only Owner of" }),
      ).getByText('Handbook'),
    ).toBeVisible();
    h.fake.failNext('brains.members.add', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook. Closing this won't undo those changes.",
      ),
    );
    expect(within(dialog).getAllByRole('status')).toContain(disclosure);
    await waitFor(() =>
      expect(
        within(
          within(dialog).getByRole('list', { name: "Brains you're the only Owner of" }),
        ).queryByText('Handbook'),
      ).toBeNull(),
    );
    h.fake.failNext('workspaces.leave', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook and Roadmap. Closing this won't undo those changes.",
      ),
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(
      writesOf(h.fake).filter((request) => request.operation === 'brains.members.update'),
    ).toHaveLength(1);
  });

  test('after every handover succeeds a failed leave retries without granting Owner again', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const disclosure = within(dialog).getByRole('status');
    h.fake.failNext('workspaces.leave', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook. Closing this won't undo those changes.",
      ),
    );
    await waitFor(() => expect(dialog).toHaveAccessibleName('Leave Acme?'));
    expect(
      within(dialog).queryByRole('list', { name: "Brains you're the only Owner of" }),
    ).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
    expect(
      writesOf(h.fake).filter((request) => request.operation === 'brains.members.add'),
    ).toHaveLength(1);
  });

  test('an ineligible person is cleared and must be chosen again', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    h.fake.members.set(
      ACME.workspaceId,
      (h.fake.members.get(ACME.workspaceId) ?? []).filter((member) => member.userId !== 'user_olu'),
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Choose someone else.',
    );
    expect(
      within(dialog).getByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeDisabled();
  });
});

describe('where leaving lands', () => {
  test('with the workspace you used last gone, leaving lands at once by the brains you opened most recently, while brain lists are still loading', async () => {
    const ZETA: SettingsApiWorkspaceSeed = { workspaceId: 'ws_zeta', name: 'Zeta', alias: 'zeta' };
    const NOTES: SettingsApiBrainSeed = {
      brainId: 'b000001c-0000-4000-8000-000000000000',
      workspaceId: ZETA.workspaceId,
      name: 'Notes',
      alias: 'notes',
      lastOpenedAt: '2026-11-01T10:00:00.000Z',
    };
    installed = installShellApis({ workspaces: [ACME, DOCS, ZETA], brains: [NOTES] });
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await readShellQuery(shellQueries(SETTINGS_API_ACCOUNT.id).brains(ZETA.workspaceId));
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ACME.workspaceId);
    for (const read of [installed.hold('brains.list'), installed.hold('brains.list')])
      onTestFinished(read.release);
    const lostAccess = everShown('You no longer have access to this workspace', router, '/acme');
    const loading = everShown('Loading', router, '/acme');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/zeta'));
    await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/zeta'));
    expect(lostAccess()).toBe(false);
    expect(loading()).toBe(false);
  });

  test('leaving takes you to the workspace you used last, not the first one listed', async () => {
    const ZETA: SettingsApiWorkspaceSeed = { workspaceId: 'ws_zeta', name: 'Zeta', alias: 'zeta' };
    installed = installShellApis({ workspaces: [ACME, DOCS, ZETA] });
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ZETA.workspaceId);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/zeta'));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  test('leaving after another window moved to This Mac lands on This Mac, not on a remaining workspace', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    rememberThisComputerAsLastPlace(SETTINGS_API_ACCOUNT.id);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/this-device/'));
  });
});

describe('the leave dialog follows the workspace while it is open', () => {
  function setRole(fake: SettingsApiFake, workspaceId: string, userId: string, role: string) {
    const members = fake.members.get(workspaceId) ?? [];
    const at = members.findIndex((member) => member.userId === userId);
    members.splice(at, 1, { ...members[at], role } as (typeof members)[number]);
  }

  const refetchWorkspaces = (h: ReturnType<typeof mountMembers>) =>
    h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).workspaces(),
    });

  test('once another Owner appears, the refusal says you can leave now and leaves focus where it was until you continue', async () => {
    const h = mountMembers(ONLY_OWNER);
    await chooseLeave(h.user);
    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await waitFor(() => expect(refusal.contains(document.activeElement)).toBe(true));
    const focused = document.activeElement;
    expect(within(refusal).queryByRole('button', { name: 'Continue to leave' })).toBeNull();

    setRole(h.fake, ONLY_OWNER.workspaceId, 'user_priya', 'owner');
    await refetchWorkspaces(h);

    expect(await within(refusal).findByText('You can leave now.')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: "You can't leave Acme yet" })).toBe(refusal);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
    expect(document.activeElement).toBe(focused);

    await h.user.click(within(refusal).getByRole('button', { name: 'Continue to leave' }));
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(confirmation).getByRole('button', { name: 'Cancel' }),
      ),
    );
    expect(leaveRequests(h.fake)).toHaveLength(0);
    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(leaveRequests(h.fake)).toHaveLength(1));
  });

  test('once the other Owner is gone, the confirmation turns into the refusal at once, with no Leave left', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    expect(within(confirmation).getByRole('button', { name: 'Leave' })).toBeTruthy();

    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');
    await refetchWorkspaces(h);

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
    await waitFor(() => expect(refusal.contains(document.activeElement)).toBe(true));
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });

  test('a leave refused because you became the only Owner does not offer to leave now from an older row', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');
    const restore = h.fake.failEvery('workspaces.list', { status: 503 });
    onTestFinished(restore);

    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(refusal).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(within(refusal).queryByText('You can leave now.')).toBeNull();
    expect(within(refusal).queryByRole('button', { name: 'Continue to leave' })).toBeNull();

    restore();
    const reread = h.fake.requests.length;
    await refetchWorkspaces(h);
    await waitFor(() =>
      expect(
        h.fake.requests.slice(reread).some((request) => request.operation === 'workspaces.list'),
      ).toBe(true),
    );
    expect(refusal).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(within(refusal).queryByText('You can leave now.')).toBeNull();
  });

  test('a leave refused while you were briefly the only Owner offers to leave once the workspace is read again, though it reads as it did before', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');
    const reread = h.fake.hold('workspaces.list', { phase: 'request' });
    onTestFinished(reread.release);
    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));
    await reread.reached;
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'owner');
    reread.release();

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(await within(refusal).findByText('You can leave now.')).toBeTruthy();
    await h.user.click(within(refusal).getByRole('button', { name: 'Continue to leave' }));
    await h.user.click(
      within(await screen.findByRole('alertdialog', { name: 'Leave Acme?' })).getByRole('button', {
        name: 'Leave',
      }),
    );
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
  });

  test('a workspace-owner refusal after a handover keeps the refusal and says which new Owners were saved', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    setRole(h.fake, HANDING_OVER.workspaceId, 'user_olu', 'admin');
    const restore = h.fake.failEvery('workspaces.list', { status: 503 });
    onTestFinished(restore);

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));

    const refusal = await screen.findByRole('dialog', {
      name: "You can't leave Acme yet",
      description:
        "You're the only Owner of Acme. Make someone else an Owner first, then leave. New Owners were saved for Handbook. Closing this won't undo those changes.",
    });
    expect(
      within(refusal).getByText(
        exactTextContent(
          "New Owners were saved for Handbook. Closing this won't undo those changes.",
        ),
      ),
    ).toBeVisible();
    expect(within(refusal).queryByRole('combobox')).toBeNull();
    expect(within(refusal).queryByText('You can leave now.')).toBeNull();
    expect(leaveRequests(h.fake)).toHaveLength(1);

    setRole(h.fake, HANDING_OVER.workspaceId, 'user_olu', 'owner');
    restore();
    await refetchWorkspaces(h);
    await h.user.click(await within(refusal).findByRole('button', { name: 'Continue to leave' }));

    expect(
      await screen.findByRole('alertdialog', {
        name: 'Leave Acme?',
        description:
          "You'll lose access to everything in this workspace. New Owners were saved for Handbook. Closing this won't undo those changes.",
      }),
    ).toBeVisible();
  });

  test('a brain a later refusal names again gets its picker back, and leaves once another Owner is listed', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA, ROADMAP]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    const disclosure = within(dialog).getByRole('status');
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    h.fake.failNext('brains.members.add', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook. Closing this won't undo those changes.",
      ),
    );
    await waitFor(() =>
      expect(
        within(dialog).queryByRole('combobox', { name: 'Choose an Owner for Handbook' }),
      ).toBeNull(),
    );
    const handbook = h.fake.brains.get(HANDBOOK.brainId);
    if (handbook === undefined) throw new Error('The seeded brain must exist');
    const setPriya = (role: 'editor' | 'owner') => {
      handbook.people = handbook.people.map((person) =>
        person.userId === 'user_priya' ? { ...person, role } : person,
      );
    };
    setPriya('editor');
    const listUnread = h.fake.failEvery('brains.list', { status: 503 });
    onTestFinished(listUnread);
    const listReads = () =>
      h.fake.requests.filter((request) => request.operation === 'brains.list').length;
    const before = listReads();

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));

    expect(
      await within(dialog).findByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(1);
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));

    listUnread();
    setPriya('owner');
    await h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId),
    });
    await refetchWorkspaces(h);

    await waitFor(() => expect(dialog).toHaveAccessibleName('Leave Acme?'));
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    expect(await screen.findByText(exactTextContent('You left Acme'))).toBeTruthy();
  });

  test('a leave refused because you became the only Owner turns the confirmation into the refusal', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');

    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(refusal).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });
});

describe('an unanswered leave from the Members page', () => {
  test('cannot confirm departure when an unfamiliar workspace still has the same ID', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    installed.failNext('workspaces.leave', { answer: 'none', applied: false });
    installed.replaceEveryAnswer('workspaces.list', {
      items: [{ id: ACME.workspaceId, kind: 'enterprise', name: 'Acme', alias: 'acme' }],
      nextCursor: null,
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await within(dialog).findByText(
      "It isn't clear whether you left this workspace. Reload the page to check.",
    );
    expect(leaveRequests(installed)).toHaveLength(1);
  });

  test.each([
    { workspaces: [ACME, DOCS], landing: '/docs' },
    { workspaces: [ACME], landing: '/~/account/workspaces' },
  ])(
    'that applied takes you to $landing beside an unfamiliar workspace',
    async ({ workspaces, landing }) => {
      installed = installShellApis({ workspaces });
      const router = openAddress('/acme/~/settings/members');
      await chooseLeave(userEvent);
      const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
      installed.failNext('workspaces.leave', { answer: 'none', applied: true });
      installed.replaceEveryAnswer('workspaces.list', {
        items: [
          ...installed.workspaces.filter(({ id }) => id !== ACME.workspaceId),
          { id: 'ws_lab', kind: 'enterprise', name: 'Design lab', alias: 'lab' },
        ],
        nextCursor: null,
      });

      await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

      await waitFor(() => expect(router.state.location.pathname).toBe(landing));
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
      expect(screen.queryByText(/You no longer have access/)).toBeNull();
      expect(leaveRequests(installed)).toHaveLength(1);
    },
  );
});

function recordedLeaveTimings() {
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  return () =>
    info.mock.calls.flatMap(([line]) => {
      if (typeof line !== 'string' || !line.startsWith('{')) return [];
      const parsed: unknown = JSON.parse(line);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'event' in parsed &&
        parsed.event === 'workspace-leave-timing'
        ? [parsed]
        : [];
    });
}

describe('how long a leave took', () => {
  test('a leave that lands logs its total time and the time the leave call itself took', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    const timings = recordedLeaveTimings();
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    const leave = installed.hold('workspaces.leave');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await leave.reached;
    const heldAt = performance.now();
    await within(dialog).findByRole('button', { name: 'Leaving' });
    const heldFor = Math.floor(performance.now() - heldAt);
    leave.release();

    await waitFor(() => expect(router.state.location.pathname).toBe('/docs'));
    const [timing, ...more] = timings();
    expect(more).toEqual([]);
    expect(timing).toEqual({
      event: 'workspace-leave-timing',
      outcome: 'left',
      totalMs: expect.any(Number),
      handoverMs: [],
      leaveMs: expect.any(Number),
      listUpdateMs: expect.any(Number),
    });
    const { leaveMs, totalMs } = timing as { leaveMs: number; totalMs: number };
    expect(leaveMs).toBeGreaterThanOrEqual(heldFor);
    expect(totalMs).toBeGreaterThanOrEqual(leaveMs);
  });

  test('a leave nobody answered logs that it failed, with the time spent checking whether it landed', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    const timings = recordedLeaveTimings();
    openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    installed.failNext('workspaces.leave', { answer: 'none', applied: false });

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await within(dialog).findByText(
      "It isn't clear whether you left this workspace. Reload the page to check.",
    );
    expect(timings()).toEqual([
      {
        event: 'workspace-leave-timing',
        outcome: 'failed',
        failure: 'unanswered',
        totalMs: expect.any(Number),
        handoverMs: [],
        leaveMs: expect.any(Number),
        rereadMs: expect.any(Number),
      },
    ]);
  });

  test('a refused leave logs that it failed, and no reread, since the refusal says it did not apply', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    const timings = recordedLeaveTimings();
    openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    installed.failNext('workspaces.leave', {
      status: 409,
      data: { reason: 'busy', retryable: true },
    });

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't leave Acme. Try again.",
    );
    expect(timings()).toEqual([
      {
        event: 'workspace-leave-timing',
        outcome: 'failed',
        failure: 'busy',
        totalMs: expect.any(Number),
        handoverMs: [],
        leaveMs: expect.any(Number),
      },
    ]);
  });
});

describe('focus once the row you acted on is gone', () => {
  test('removing a member moves focus to the Members search box', async () => {
    const h = mountMembers({
      ...CO_OWNER,
      members: [ME_AS('owner'), person('user_priya', 'Priya Rao', 'member')],
    });
    const trigger = await screen.findByRole('button', { name: 'More actions for Priya Rao' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Remove from workspace' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('table', { name: 'Members' }))
          .getByText('Priya Rao')
          .closest('tr')?.textContent,
      ).toContain('Deactivated'),
    );
    expect(trigger).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
    );
  });

  test('leaving from the account page moves focus into the named workspace list, onto its first row', async () => {
    const h = mountSettingsSection(
      ({ host }) => (
        <AccountWorkspacesSection
          host={host}
          scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
          left={() => undefined}
        />
      ),
      { workspaces: [ACME, DOCS] },
    );
    await h.user.click(await screen.findByRole('button', { name: 'Leave Acme' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Acme' })).toBeNull());
    await waitFor(() =>
      expect(
        within(screen.getByRole('group', { name: 'Your workspaces' })).getByRole('button', {
          name: 'Leave Docs',
        }),
      ).toHaveFocus(),
    );
  });
});
