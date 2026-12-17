import { useQuery } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { WorkspaceSettingsPage } from '@/cloud-web/SettingsPages';
import { shellQueries } from '@/cloud-web/shell-data';
import { shellWorkspaces } from '@/cloud-web/shell-lists';
import { WorkspaceSwitcher } from '@/cloud-web/WorkspaceSwitcher';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { rememberLastWorkspace } from '@/lib/last-open-brain';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { WorkspaceGeneralSection } from './WorkspaceGeneralSection';

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
};
const GLOBEX: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_globex',
  name: 'Globex',
  alias: 'globex',
  role: 'member',
};
const DOCS: SettingsApiBrainSeed = {
  brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  workspaceId: ACME.workspaceId,
  name: 'Docs',
  alias: 'docs',
  role: 'owner',
};
const { brainId: docsBrainId, ...docsFields } = DOCS;
const DOCS_BRAIN = { ...docsFields, id: docsBrainId, brainId: docsBrainId };
const SCOPE = {
  layer: 'workspace',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: ACME.workspaceId,
} as const;

function mountGeneral({
  role = 'owner',
  brains = [],
  workspaces = [ACME, GLOBEX],
}: {
  role?: 'owner' | 'admin' | 'member';
  brains?: readonly SettingsApiBrainSeed[];
  workspaces?: readonly SettingsApiWorkspaceSeed[];
} = {}) {
  return mountSettingsSection(
    ({ host }) => (
      <WorkspaceGeneralSection
        host={host}
        scope={SCOPE}
        location="Acme"
        open={() => undefined}
        deleted={() => undefined}
        unavailable={() => null}
      />
    ),
    {
      workspaces: workspaces.map((entry) =>
        entry.workspaceId === ACME.workspaceId ? { ...entry, role } : entry,
      ),
      brains,
    },
  );
}

function WorkspaceNames() {
  const list = useQuery(shellQueries(SETTINGS_API_ACCOUNT.id).workspaces());
  return (
    <ShellSidebarProvider>
      <WorkspaceSwitcher
        accountId={SETTINGS_API_ACCOUNT.id}
        query={list}
        workspaces={list.data === undefined ? null : shellWorkspaces(list.data)}
        joining={[]}
        guests={[]}
        currentGuest={null}
        current={null}
        unread={new Map()}
      />
    </ShellSidebarProvider>
  );
}

function mountRoute(workspaces: readonly SettingsApiWorkspaceSeed[]) {
  const root = createRootRoute({
    component: () => (
      <>
        <WorkspaceNames />
        <Outlet />
      </>
    ),
  });
  const general = createRoute({
    getParentRoute: () => root,
    path: '/acme/~/settings/general',
    component: () => <WorkspaceSettingsPage alias="acme" sectionId="general" />,
  });
  const home = createRoute({
    getParentRoute: () => root,
    path: '/$workspace',
    component: () => <p>Workspace home</p>,
  });
  const setup = createRoute({
    getParentRoute: () => root,
    path: '/setup',
    component: () => <p>Set up workspace</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([general, home, setup]),
    history: createMemoryHistory({ initialEntries: ['/acme/~/settings/general'] }),
  });
  const h = mountSettingsSection(() => <RouterProvider router={router} />, {
    workspaces,
    brains: [DOCS],
  });
  return { ...h, router };
}

async function openDialog(h: ReturnType<typeof mountGeneral>) {
  const trigger = await screen.findByRole('button', { name: 'Delete workspace' });
  await vi.waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  await h.user.click(trigger);
  return screen.findByRole('alertdialog', { name: 'Delete Acme?' });
}

async function confirm(h: ReturnType<typeof mountGeneral>, dialog: HTMLElement) {
  await h.user.type(
    within(dialog).getByRole('textbox', { name: 'Type Acme to confirm.' }),
    'Acme{Enter}',
  );
}

function deletions(h: ReturnType<typeof mountGeneral>) {
  return h.fake.requests.filter((request) => request.operation === 'workspaces.delete');
}

describe('Workspace deletion', () => {
  test.for(['owner', 'admin', 'member'] as const)(
    'only owners see Danger zone (%s)',
    async (role) => {
      mountGeneral({ role });
      await screen.findByText('Teams Pro');
      expect(screen.queryByText('Danger zone') !== null).toBe(role === 'owner');
    },
  );

  test('a denied server decision hides deletion even when the caller is an owner', async () => {
    mountGeneral({ workspaces: [{ ...ACME, canDelete: false }] });
    await screen.findByText('Teams Pro');
    expect(screen.queryByText('Danger zone')).toBeNull();
  });

  test.for(['pending'] as const)(
    'a brain whose setup is %s can be submitted and its server refusal stays in the dialog',
    async (status) => {
      const h = mountGeneral({ brains: [{ ...DOCS, status }] });
      const dialog = await openDialog(h);
      h.fake.failNext('workspaces.delete', { status: 409 });
      await confirm(h, dialog);
      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        "The workspace couldn't be deleted. Try again.",
      );
      expect(deletions(h)).toHaveLength(1);
      expect(h.fake.workspaces.map((entry) => entry.name)).toContain('Acme');
    },
  );

  test.for(['ready', 'suspended'] as const)(
    'Delete remains available for a %s brain',
    async (status) => {
      const h = mountGeneral({ brains: [{ ...DOCS, status }] });
      expect(await openDialog(h)).toBeTruthy();
    },
  );

  test('a failed brain-list read does not prevent deletion or leave known brain caches behind', async () => {
    const h = mountGeneral();
    h.fake.failNext('brains.list', { status: 403 });
    const keys = settingsKeys(SETTINGS_API_ACCOUNT.id);
    h.queries.setQueryData(keys.brain(DOCS.brainId), DOCS_BRAIN);
    const dialog = await openDialog(h);
    await confirm(h, dialog);
    expect(await screen.findByText(exactTextContent('Acme deleted'))).toBeTruthy();
    expect(h.queries.getQueryData(keys.brain(DOCS.brainId))).toBeUndefined();
  });

  test('the dialog warns that a subscribed workspace loses its subscription with no refund', async () => {
    const h = mountGeneral({
      workspaces: [{ ...ACME, billing: { status: 'active', cancelAt: null } }, GLOBEX],
    });
    const dialog = await openDialog(h);
    expect(dialog.textContent).toContain(
      "Nobody can open Acme or its brains. Its subscription is cancelled right away, with no refund. This can't be undone.",
    );
  });

  test('the dialog does not mention a subscription for a workspace without one', async () => {
    const h = mountGeneral();
    const dialog = await openDialog(h);
    expect(dialog.textContent).not.toContain('subscription');
  });

  test('the exact typed name gates deletion and pending deletion cannot close or submit twice', async () => {
    const h = mountGeneral();
    const dialog = await openDialog(h);
    expect(dialog.textContent).toContain(
      "Nobody can open Acme or its brains. This can't be undone.",
    );
    expect(within(dialog).getByRole('button', { name: 'Copy workspace name' })).toBeTruthy();
    const field = within(dialog).getByRole('textbox', { name: 'Type Acme to confirm.' });
    const submit = within(dialog).getByRole('button', {
      name: 'Delete workspace',
    }) as HTMLButtonElement;
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    expect(submit.disabled).toBe(true);
    await h.user.type(field, 'acme');
    expect(submit.disabled).toBe(true);
    await h.user.clear(field);
    await h.user.type(field, 'Acme ');
    expect(submit.disabled).toBe(true);
    await h.user.clear(field);
    await h.user.type(field, 'Acme');
    expect(submit.disabled).toBe(false);
    const held = h.fake.hold('workspaces.delete');
    await h.user.click(submit);
    await held.reached;
    expect(within(dialog).getByRole('button', { name: 'Deleting' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    held.release();
    await h.settled();
    expect(deletions(h)).toHaveLength(1);
    const [sent] = deletions(h);
    expect(new URL(sent?.url ?? '').searchParams.getAll('confirmation')).toEqual(['Acme']);
    expect(sent?.init.body ?? null).toBeNull();
    expect(await screen.findByText(exactTextContent('Acme deleted'))).toBeTruthy();
  });

  test.for([
    { hasOther: true, answer: 'accepted' },
    { hasOther: false, answer: 'accepted' },
    { hasOther: true, answer: 'not-found' },
    { hasOther: false, answer: 'not-found' },
    { hasOther: true, answer: 'unanswered' },
    { hasOther: false, answer: 'unanswered' },
  ] as const)(
    '$answer leaves the workspace, clears its caches and switcher (another workspace: $hasOther)',
    async ({ hasOther, answer }) => {
      const h = mountRoute(hasOther ? [ACME, GLOBEX] : [ACME]);
      const keys = settingsKeys(SETTINGS_API_ACCOUNT.id);
      h.queries.setQueryData(keys.brain(DOCS.brainId), DOCS_BRAIN);
      h.queries.setQueryData(keys.brainMembers(DOCS.brainId), { old: true });
      const dialog = await openDialog(h);
      if (answer === 'not-found')
        h.fake.failNext('workspaces.delete', { status: 404, applied: true });
      else if (answer === 'unanswered')
        h.fake.failNext('workspaces.delete', { answer: 'none', applied: true });
      await confirm(h, dialog);
      await vi.waitFor(() =>
        expect(h.router.state.location.pathname).toBe(hasOther ? '/globex' : '/setup'),
      );
      expect(
        await screen.findByText(
          exactTextContent(
            answer === 'accepted' ? 'Acme deleted' : 'This workspace is no longer available.',
          ),
        ),
      ).toBeTruthy();
      await h.settled();
      expect(screen.queryByText('Not saved')).toBeNull();
      expect(
        h.fake.requests.filter((request) => request.operation === 'workspaces.update'),
      ).toHaveLength(0);
      await h.user.click(screen.getByRole('button', { name: 'Choose a workspace' }));
      const choices = await screen.findByRole('menu', { name: 'Switch workspace' });
      expect(within(choices).queryByText('Acme')).toBeNull();
      expect(within(choices).queryByText('Globex') !== null).toBe(hasOther);
      expect(h.queries.getQueryData(keys.brain(DOCS.brainId))).toBeUndefined();
      expect(h.queries.getQueryData(keys.brainMembers(DOCS.brainId))).toBeUndefined();
      expect(h.queries.getQueryData(keys.brains(ACME.workspaceId))).toBeUndefined();
    },
  );

  test('deleting takes you to the workspace you used last, not the first one listed', async () => {
    const INITECH: SettingsApiWorkspaceSeed = {
      workspaceId: 'ws_initech',
      name: 'Initech',
      alias: 'initech',
      role: 'member',
    };
    const h = mountRoute([ACME, GLOBEX, INITECH]);
    const dialog = await openDialog(h);
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, INITECH.workspaceId);
    await confirm(h, dialog);
    await vi.waitFor(() => expect(h.router.state.location.pathname).toBe('/initech'));
  });

  test('a plain gateway 500 keeps the deletion outcome uncertain', async () => {
    const h = mountGeneral();
    const dialog = await openDialog(h);
    routePublicApiRequests(window, (_scope, url, init) => {
      if (
        init.method === 'DELETE' &&
        new URL(url).pathname === `/v1/workspaces/${ACME.workspaceId}`
      )
        return Promise.resolve(new Response('Internal server error', { status: 500 }));
      return fetch(url, init);
    });
    await confirm(h, dialog);
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "It isn't clear whether the workspace was deleted. Reload the page to check.",
    );
    expect((within(dialog).getByRole('textbox') as HTMLInputElement).value).toBe('Acme');
  });

  test('an unavailable workspace still discloses subscription cancellation when leaving', async () => {
    const h = mountRoute([ACME, GLOBEX]);
    const dialog = await openDialog(h);
    h.fake.failNext('workspaces.delete', {
      status: 404,
      applied: true,
      data: { subscriptionCanceled: true },
      message: 'Workspace unavailable.',
    });
    await confirm(h, dialog);
    await vi.waitFor(() => expect(h.router.state.location.pathname).toBe('/globex'));
    expect(
      await screen.findByText(
        exactTextContent(
          'This workspace is no longer available. Its subscription is already cancelled, with no refund.',
        ),
      ),
    ).toBeTruthy();
    expect(screen.queryByText(exactTextContent('Acme deleted'))).toBeNull();
  });

  test.for([
    {
      status: 409,
      data: { reason: 'workspace_deletion_limit', retryable: false },
      message:
        'This workspace exceeds the brain limit for deleting it here. Contact support@openknowledge.com.',
    },
    {
      status: 409,
      data: { reason: 'billing_not_configured', retryable: false },
      message: "The workspace wasn't deleted. Contact support@openknowledge.com.",
    },
    {
      status: 409,
      data: {
        reason: 'brain_access_blocked',
        retryable: false,
        brainId: '5f0c3a52-6c55-4d3e-9a43-8b1b7e0f2a10',
      },
      message:
        "This workspace can't be deleted until we fix a problem with access to one of its brains.",
    },
    {
      status: 409,
      data: { reason: 'brain_access_blocked', retryable: false },
      message:
        "This workspace can't be deleted until we fix a problem with access to one of its brains.",
    },
    { status: 500, message: "The workspace wasn't deleted. Contact support@openknowledge.com." },
    { status: 503, message: "The workspace wasn't deleted. Try again shortly." },
    {
      status: 503,
      serverMessage: 'Authorization is unavailable',
      message: "The workspace wasn't deleted. Try again shortly.",
    },
    {
      status: 503,
      code: 'DELETION_INCOMPLETE',
      data: { subscriptionCanceled: true },
      serverMessage: 'Workspace changes must finish.',
      message:
        "The workspace wasn't deleted. Its subscription is already cancelled, with no refund. Try again shortly.",
    },
    {
      status: 400,
      data: { subscriptionCanceled: true },
      serverMessage: 'Workspace name changed.',
      message:
        'The workspace name has changed. Its subscription is already cancelled, with no refund. Reload the page and try again.',
    },
    {
      status: 409,
      code: 'DELETION_FAILED',
      data: { subscriptionCanceled: true },
      serverMessage: 'Permission refused.',
      message:
        "The workspace wasn't deleted. Its subscription is already cancelled, with no refund. Contact support@openknowledge.com.",
    },
    {
      status: 409,
      code: 'BRAIN_ACCESS_BLOCKED',
      data: { subscriptionCanceled: true },
      serverMessage:
        "This brain's access can't change until a problem with an earlier access update to it is fixed. Its subscription is already cancelled, with no refund.",
      message:
        "This workspace can't be deleted until we fix a problem with access to one of its brains. Its subscription is already cancelled, with no refund.",
    },
    {
      status: 409,
      code: 'DELETION_FAILED',
      data: { subscriptionCanceled: true },
      serverMessage:
        'The workspace was not deleted. Contact support@openknowledge.com to finish deleting it.',
      message:
        "The workspace wasn't deleted. Its subscription is already cancelled, with no refund. Contact support@openknowledge.com.",
    },
    {
      status: 503,
      code: 'DELETION_INCOMPLETE',
      data: { subscriptionCanceled: true },
      serverMessage: 'Billing is unavailable, so the workspace was not deleted; retry shortly',
      message:
        "The workspace wasn't deleted. Its subscription is already cancelled, with no refund. Try again shortly.",
    },
    { status: 403, message: "You can't delete this workspace." },
    {
      status: 400,
      serverMessage: 'Workspace name changed.',
      message: 'The workspace name has changed. Reload the page to check.',
    },
    {
      status: 409,
      code: 'CONCURRENT_OPERATION',
      serverMessage: 'Workspace changed. Its subscription is already cancelled, with no refund.',
      message: "The workspace couldn't be deleted. Try again.",
    },
    {
      status: 404,
      serverMessage: 'Route not found',
      message: "The workspace couldn't be deleted. Reload the page to check.",
    },
    {
      status: 409,
      code: 'CONCURRENT_OPERATION',
      message: "The workspace couldn't be deleted. Try again.",
    },
  ])(
    'a $status refusal stays inline without a retry',
    async ({ message, serverMessage, ...failure }) => {
      const h = mountGeneral();
      const dialog = await openDialog(h);
      h.fake.failNext('workspaces.delete', { ...failure, message: serverMessage });
      await confirm(h, dialog);
      await within(dialog).findByRole('alert');
      expect(within(dialog).getByRole('alert').textContent).toBe(message);
      expect((within(dialog).getByRole('textbox') as HTMLInputElement).value).toBe('Acme');
      await h.settled();
      expect(deletions(h)).toHaveLength(1);
      expect(h.fake.workspaces.map((entry) => entry.name)).toContain('Acme');
    },
  );
});
