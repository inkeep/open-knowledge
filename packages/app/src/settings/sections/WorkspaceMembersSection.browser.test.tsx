import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { msg } from '@lingui/core/macro';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, within } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { WorkspaceSettingsPage } from '@/cloud-web/SettingsPages';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { offersCompanyAccess } from '@/lib/data/settings-access';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOperation,
  type SettingsApiOptions,
  type SettingsApiWorkspaceSeed,
  withWorkspaceGrants,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import {
  workspaceActiveMembersReadOptions,
  workspaceListReadOptions,
} from '@/lib/data/settings-reads';
import {
  ListedWorkspace,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { i18n } from '@/lib/i18n';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import {
  WorkspaceMemberDirectorySection,
  WorkspaceMembersSection,
  type WorkspaceMembersSectionProps,
} from './WorkspaceMembersSection';

const SWITCH_LABEL = 'Let members add other members';
const DAY_MS = 86_400_000;
const NOV_9_3PM = new Date(2026, 10, 9, 15).getTime();

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  companyDomains: ['acme.test'],
  members: [
    {
      userId: SETTINGS_API_ACCOUNT.userId,
      name: SETTINGS_API_ACCOUNT.name,
      email: SETTINGS_API_ACCOUNT.email,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
  ],
  invitations: [
    {
      kind: 'workspace',
      id: 'inv_from_member',
      email: 'kai@acme.test',
      role: 'member',
      status: 'pending',
      createdAt: '2026-10-21T12:00:00.000Z',
      expiresAt: '2026-11-04T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_expired_from_member',
      email: 'old@acme.test',
      role: 'member',
      status: 'expired',
      createdAt: '2026-10-01T12:00:00.000Z',
      expiresAt: '2026-10-15T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_from_owner',
      email: 'lee@acme.test',
      role: 'admin',
      status: 'pending',
      createdAt: '2026-10-20T12:00:00.000Z',
      expiresAt: '2026-11-03T12:00:00.000Z',
      brains: [],
    },
  ],
  memberSentInvitationIds: ['inv_from_member', 'inv_expired_from_member'],
};

interface MountGate {
  readonly shown: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly show: () => void;
}

function mountGate(): MountGate {
  let shown = false;
  const listeners = new Set<() => void>();
  return {
    shown: () => shown,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    show: () =>
      act(() => {
        shown = true;
        for (const listener of listeners) listener();
      }),
  };
}

function Gated({ gate, children }: { readonly gate: MountGate; readonly children: ReactNode }) {
  return useSyncExternalStore(gate.subscribe, gate.shown) ? children : null;
}

const ALWAYS_SHOWN: MountGate = {
  shown: () => true,
  subscribe: () => () => undefined,
  show: () => undefined,
};

function mountMembers(
  workspace: SettingsApiWorkspaceSeed = ACME,
  gate: MountGate = ALWAYS_SHOWN,
  account: NonNullable<SettingsApiOptions['account']> = SETTINGS_API_ACCOUNT,
  callbacks: Partial<Pick<WorkspaceMembersSectionProps, 'left'>> = {},
) {
  return mountSettingsSection(
    ({ host }) => (
      <Gated gate={gate}>
        <ListedWorkspace
          host={host}
          accountId={SETTINGS_API_ACCOUNT.userId}
          workspaceId={workspace.workspaceId}
        >
          {(entry) => (
            <WorkspaceMembersSection
              host={host}
              scope={{
                layer: 'workspace',
                accountId: SETTINGS_API_ACCOUNT.userId,
                workspaceId: workspace.workspaceId,
              }}
              entry={entry}
              location={workspace.name}
              companyDomain={account.companyDomain}
              open={() => undefined}
              left={callbacks.left ?? (() => undefined)}
              unavailable={({ retry }) => (
                <div role="alert">
                  unavailable
                  <Button onClick={retry}>Retry</Button>
                </div>
              )}
            />
          )}
        </ListedWorkspace>
      </Gated>
    ),
    { workspaces: [workspace], account },
  );
}

describe('WorkspaceMembersSection: member invitation setting removed', () => {
  test('a Personal workspace has no such setting', async () => {
    const h = mountMembers({ ...ACME, kind: 'personal' });
    expect(await screen.findByText('kai@acme.test')).toBeTruthy();
    await h.settled();
    expect(h.fake.requests.some((request) => request.operation === 'workspaces.list')).toBe(true);
    expect(screen.queryByRole('switch', { name: SWITCH_LABEL })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
  });
});

const SAM_AT_ACME = {
  ...SETTINGS_API_ACCOUNT,
  email: 'sam@acme.test',
  companyDomain: 'acme.test',
};

function domainRequests(fake: SettingsApiFake): unknown[] {
  return fake.requests
    .filter(
      (request) =>
        request.operation === 'workspaces.companyDomains.approve' ||
        request.operation === 'workspaces.companyDomains.remove',
    )
    .map((request) => `${request.method} ${request.params.domain}`);
}

describe('WorkspaceMembersSection: company access', () => {
  test('an owner approves their Google Workspace domain after confirming', async () => {
    const h = mountMembers({ ...ACME, companyDomains: [] }, ALWAYS_SHOWN, SAM_AT_ACME);
    expect(await screen.findByRole('heading', { name: 'Company access' })).toBeTruthy();

    await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve acme.test?' });
    expect(dialog.textContent).toContain('People at acme.test can join without an invitation.');
    expect(domainRequests(h.fake)).toEqual([]);

    await h.user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await h.settled();

    expect(domainRequests(h.fake)).toEqual(['PUT acme.test']);
    expect(await screen.findByText('acme.test approved')).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('button', { name: 'Remove acme.test' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve acme.test' })).toBeNull();
    expect(h.fake.violations).toEqual([]);
  });

  test('each approved domain says who approved it and when, and an approvable domain says it is yours', async () => {
    const h = mountMembers({ ...ACME, companyDomains: ['beta.test'] }, ALWAYS_SHOWN, SAM_AT_ACME);
    const section = await screen.findByRole('region', { name: 'Company access' });
    expect(
      await within(section).findByText(/^Approved by Ana · (Sep 30|Oct 1)(, 2026)?$/),
    ).toBeTruthy();
    expect(within(section).getByText('Your Google Workspace domain')).toBeTruthy();
    expect(section.textContent).toContain(
      'People with a Google Workspace account at an approved domain can join this workspace as members, without an invitation. Members at an approved domain can also invite others from the same domain.',
    );
    await h.settled();
    expect(h.fake.violations).toEqual([]);
  });

  test('after an approval, keyboard focus returns to the approved domain action', async () => {
    const h = mountMembers({ ...ACME, companyDomains: [] }, ALWAYS_SHOWN, SAM_AT_ACME);
    await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve acme.test?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await h.settled();

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const removeButton = await screen.findByRole('button', { name: 'Remove acme.test' });
    await vi.waitFor(() => expect(document.activeElement).toBe(removeButton));
  });

  test('cancelling an approval sends nothing', async () => {
    const h = mountMembers({ ...ACME, companyDomains: [] }, ALWAYS_SHOWN, SAM_AT_ACME);
    await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve acme.test?' });

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(domainRequests(h.fake)).toEqual([]);
    expect(screen.getByRole('button', { name: 'Approve acme.test' })).toBeTruthy();
  });

  test('an approval the server refuses says why inside the dialog, which stays open', async () => {
    const h = mountMembers({ ...ACME, companyDomains: [] }, ALWAYS_SHOWN, SAM_AT_ACME);
    h.fake.failNext('workspaces.companyDomains.approve', {
      status: 409,
      code: 'COMPANY_DOMAIN_REFUSED',
      data: { domainRefusal: 'school_domain' },
    });
    await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve acme.test?' });

    await h.user.click(within(dialog).getByRole('button', { name: 'Approve' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe(
      "Not approved: school domains can't be used for company access.",
    );
    expect(screen.getByRole('alertdialog', { name: 'Approve acme.test?' })).toBe(dialog);
    expect(screen.queryByRole('button', { name: 'Remove acme.test' })).toBeNull();
  });

  test('company access is hidden when no domains are approved and the account has none to approve', async () => {
    const h = mountMembers({ ...ACME, companyDomains: [] });
    await screen.findByRole('table', { name: 'Members' });
    await h.settled();

    expect(screen.getByRole('table', { name: 'Members' })).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull(),
    );
  });

  test('members wait for company access before becoming interactive', async () => {
    const gate = mountGate();
    const h = mountMembers({ ...ACME, companyDomains: [] }, gate);
    const loading = h.fake.hold('workspaces.companyDomains.list');
    gate.show();
    await loading.reached;

    await vi.waitFor(() => {
      expect(
        h.queries.getQueryState(
          settingsKeys(SETTINGS_API_ACCOUNT.userId).workspaceRoster(ACME.workspaceId),
        )?.status,
      ).toBe('success');
      expect(
        h.queries.getQueryState(
          settingsKeys(SETTINGS_API_ACCOUNT.userId).workspaceInvitations(ACME.workspaceId),
        )?.status,
      ).toBe('success');
    });
    expect(screen.queryByRole('searchbox', { name: 'Find a member' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
    loading.release();
    await h.settled();

    await vi.waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull(),
    );
    expect(await screen.findByRole('table', { name: 'Members' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBeTruthy();
  });

  test('company access loads while the member list is still pending', async () => {
    const gate = mountGate();
    const h = mountMembers(ACME, gate);
    const members = h.fake.hold('workspaces.members.list');
    const domains = h.fake.hold('workspaces.companyDomains.list');
    gate.show();
    await members.reached;

    await vi.waitFor(() =>
      expect(requestsFor(h.fake, 'workspaces.companyDomains.list')).toHaveLength(1),
    );
    expect(screen.queryByRole('searchbox', { name: 'Find a member' })).toBeNull();
    domains.release();
    members.release();

    expect(await screen.findByRole('button', { name: 'Remove acme.test' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Members' })).toBeTruthy();
  });

  test('a personal workspace does not wait for or request company access', async () => {
    const h = mountMembers({ ...ACME, kind: 'personal' });
    expect(await screen.findByRole('table', { name: 'Members' })).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.companyDomains.list')).toEqual([]);
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
  });

  test.each([{ companyDomains: [] }, { companyDomains: ['acme.test'] }])(
    'refreshing $companyDomains preserves the member search and its position',
    async ({ companyDomains }) => {
      const h = mountMembers({ ...ACME, companyDomains });
      const search = await screen.findByRole('searchbox', { name: 'Find a member' });
      await h.user.type(search, 'Ana');
      const top = search.getBoundingClientRect().top;
      const loading = h.fake.hold('workspaces.companyDomains.list');
      const refreshed = h.queries.invalidateQueries({
        queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).workspaceCompanyDomains(
          ACME.workspaceId,
        ),
      });
      await loading.reached;

      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
      expect(search.getBoundingClientRect().top).toBe(top);
      loading.release();
      await refreshed;

      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
      expect(search.getBoundingClientRect().top).toBe(top);
      expect(search).toHaveValue('Ana');
    },
  );

  test('removing the last domain warns that invitations members sent are canceled, and they leave the list', async () => {
    const h = mountMembers();
    expect(await screen.findByText('kai@acme.test')).toBeTruthy();

    await h.user.click(await screen.findByRole('button', { name: 'Remove acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove acme.test?' });
    expect(dialog.textContent).toContain(
      "New people at acme.test will need an invitation to join. No one is removed. Members' pending invitations to acme.test are canceled.",
    );

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await h.settled();

    expect(domainRequests(h.fake)).toEqual(['DELETE acme.test']);
    expect(await screen.findByText('acme.test removed')).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a member' })),
    );
    await vi.waitFor(() => expect(screen.queryByText('kai@acme.test')).toBeNull());
    expect(screen.getByText('lee@acme.test')).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test('removing the last domain keeps company access visible when the account can approve it again', async () => {
    const h = mountMembers(ACME, ALWAYS_SHOWN, SAM_AT_ACME);
    await h.user.click(await screen.findByRole('button', { name: 'Remove acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove acme.test?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await h.settled();

    const approve = await screen.findByRole('button', { name: 'Approve acme.test' });
    expect(screen.getByRole('heading', { name: 'Company access' })).toBeTruthy();
    await vi.waitFor(() => expect(document.activeElement).toBe(approve));
  });

  test('removing one of several domains warns only about invitations to that domain', async () => {
    const h = mountMembers({ ...ACME, companyDomains: ['acme.test', 'beta.test'] });
    await h.user.click(await screen.findByRole('button', { name: 'Remove beta.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove beta.test?' });

    expect(dialog.textContent).toContain(
      "New people at beta.test will need an invitation to join. No one is removed. Members' pending invitations to beta.test are canceled.",
    );
    expect(dialog.textContent).not.toContain('acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(domainRequests(h.fake)).toEqual([]);
  });

  test('when the approved domains cannot be read, the section says so and retries', async () => {
    const gate = mountGate();
    const h = mountMembers(ACME, gate);
    h.fake.failNext('workspaces.companyDomains.list', { status: 403 });
    gate.show();

    const problem = await screen.findByRole('alert');
    expect(problem.textContent).toBe("Couldn't load the approved company domains.");
    const search = screen.getByRole('searchbox', { name: 'Find a member' });
    await h.user.type(search, 'Ana');
    const loading = h.fake.hold('workspaces.companyDomains.list');
    await h.user.click(screen.getByRole('button', { name: 'Try again' }));
    await loading.reached;

    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
    loading.release();

    expect(await screen.findByRole('button', { name: 'Remove acme.test' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
    expect(search).toHaveValue('Ana');
  });
});

const DIRECTORY: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  members: [
    {
      userId: SETTINGS_API_ACCOUNT.userId,
      name: SETTINGS_API_ACCOUNT.name,
      email: SETTINGS_API_ACCOUNT.email,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_maya',
      name: 'Maya Chen',
      email: 'maya@acme.test',
      role: 'admin',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_priya',
      name: 'Priya Rao',
      email: 'priya@acme.test',
      role: 'member',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_gone',
      name: 'Gone Person',
      email: 'gone@acme.test',
      role: 'member',
      status: 'removed',
      removedAt: '2026-10-01T00:00:00.000Z',
    },
  ],
  invitations: [
    {
      kind: 'workspace',
      id: 'inv_lee',
      email: 'lee@acme.test',
      role: 'admin',
      status: 'pending',
      createdAt: '2026-10-20T12:00:00.000Z',
      expiresAt: '2026-11-03T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_old',
      email: 'old@elsewhere.test',
      role: 'member',
      status: 'expired',
      createdAt: '2026-09-01T12:00:00.000Z',
      expiresAt: '2026-09-15T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_done',
      email: 'joined@acme.test',
      role: 'member',
      status: 'accepted',
      createdAt: '2026-09-01T12:00:00.000Z',
      expiresAt: '2026-09-15T12:00:00.000Z',
      brains: [],
    },
  ],
};

function shownRows(): string[] {
  return within(screen.getByRole('table', { name: 'Members' }))
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent ?? '');
}

function mountMembersPage(workspace: SettingsApiWorkspaceSeed) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const settings = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/~/settings/$',
    component: function SettingsAt() {
      const { workspace, _splat } = settings.useParams();
      return <WorkspaceSettingsPage alias={workspace} sectionId={_splat} />;
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([settings]),
    history: createMemoryHistory({ initialEntries: [`/${workspace.alias}/~/settings/members`] }),
  });
  const harness = mountSettingsSection(() => <RouterProvider router={router} />, {
    workspaces: [workspace],
  });
  return { harness, router };
}

function restoreViewportAfterTest() {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
}

async function addAppStylesheet() {
  const stylesheet = document.createElement('style');
  document.head.append(stylesheet);
  onTestFinished(() => stylesheet.remove());
  stylesheet.textContent = await commands.buildAppStylesheet();
}

async function resizeViewport(width: number, signal: AbortSignal) {
  signal.throwIfAborted();
  await page.viewport(width, 1100);
  signal.throwIfAborted();
}

function textBox(element: HTMLElement, text: string): DOMRect {
  const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
  if (!(node instanceof Text)) throw new Error(`Missing text: ${text}`);
  const start = node.data.indexOf(text);
  if (start < 0) throw new Error(`Missing text: ${text}`);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + text.length);
  return range.getBoundingClientRect();
}

function visibleArea(element: HTMLElement): {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
} {
  let left = 0;
  let right = window.innerWidth;
  let top = Number.NEGATIVE_INFINITY;
  let bottom = Number.POSITIVE_INFINITY;
  for (let el: HTMLElement | null = element; el; el = el.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (overflowX !== 'visible') {
      const clipLeft = box.left + el.clientLeft;
      left = Math.max(left, clipLeft);
      right = Math.min(right, clipLeft + el.clientWidth);
    }
    if (overflowY !== 'visible') {
      const clipTop = box.top + el.clientTop;
      top = Math.max(top, clipTop);
      bottom = Math.min(bottom, clipTop + el.clientHeight);
    }
  }
  return { left, right, top, bottom };
}

function expectWholeTextVisible(element: HTMLElement, text: string, label: string) {
  const box = textBox(element, text);
  const visible = visibleArea(element);
  expect(box.width, label).toBeGreaterThan(0);
  expect.soft(box.left, label).toBeGreaterThanOrEqual(visible.left);
  expect.soft(box.right, label).toBeLessThanOrEqual(visible.right);
  expect.soft(box.top, `${label} top`).toBeGreaterThanOrEqual(visible.top);
  expect.soft(box.bottom, `${label} bottom`).toBeLessThanOrEqual(visible.bottom);
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function contentBox(cell: HTMLElement): { readonly left: number; readonly right: number } {
  const box = cell.getBoundingClientRect();
  const style = getComputedStyle(cell);
  return {
    left: box.left + Number.parseFloat(style.paddingLeft),
    right: box.right - Number.parseFloat(style.paddingRight),
  };
}

describe('WorkspaceMembersSection: the members list', () => {
  test('keeps invitation addresses, statuses and roles readable on a phone', async ({ signal }) => {
    restoreViewportAfterTest();
    await addAppStylesheet();
    await resizeViewport(375, signal);
    mountMembersPage(DIRECTORY);
    await screen.findByText('old@elsewhere.test');
    await document.fonts.ready;

    for (const width of [375, 320]) {
      await resizeViewport(width, signal);
      for (const [address, status, role] of [
        ['lee@acme.test', 'Invited', 'Admin'],
        ['old@elsewhere.test', 'Expired', 'Member'],
      ] as const) {
        const row = within(memberRow(address));
        const email = row.getByText(address);
        const identity = textBox(email, address);
        expectWholeTextVisible(email, address, `${address} at ${width}px`);
        const nameCell = email.closest('td');
        if (nameCell === null) throw new Error(`${address} has no Name cell`);
        expect
          .soft(identity.right, `${address} at ${width}px`)
          .toBeLessThanOrEqual(contentBox(nameCell).right);
        const statusBox = row.getByText(status).getBoundingClientRect();
        const offeredRole = document.createRange();
        offeredRole.selectNodeContents(row.getByText(role));
        const roleBox = offeredRole.getBoundingClientRect();
        for (const box of [identity, statusBox, roleBox]) {
          expect(box.width).toBeGreaterThan(0);
          expect(box.left).toBeGreaterThanOrEqual(0);
          expect(box.right).toBeLessThanOrEqual(width);
        }
        expect
          .soft(overlaps(statusBox, roleBox), `${status} and ${role} at ${width}px`)
          .toBe(false);
      }
    }
  });

  test('keeps every language’s invitation status inside the Role cell on a phone', async ({
    signal,
  }) => {
    restoreViewportAfterTest();
    onTestFinished(() =>
      act(() => {
        void dynamicActivate(FALLBACK_LOCALE);
      }),
    );
    for (const locale of SUPPORTED_LOCALES) {
      await dynamicActivate(locale);
      signal.throwIfAborted();
    }
    await dynamicActivate(FALLBACK_LOCALE);
    await addAppStylesheet();
    await resizeViewport(320, signal);
    mountMembersPage(DIRECTORY);
    await screen.findByText('old@elsewhere.test');

    for (const locale of SUPPORTED_LOCALES) {
      signal.throwIfAborted();
      act(() => i18n.activate(locale));
      await document.fonts.ready;
      for (const [address, status, role] of [
        ['lee@acme.test', msg`Invited`, msg`Admin`],
        ['old@elsewhere.test', msg`Expired`, msg`Member`],
      ] as const) {
        const row = within(memberRow(address));
        const statusText = i18n._(status);
        const label = `${locale} ${statusText}`;
        const statusTag = row.getByText(statusText, { exact: true });
        const roleLabel = row.getByText(i18n._(role), { exact: true });
        const roleCell = roleLabel.closest('td');
        if (roleCell === null) throw new Error(`${address} has no Role cell`);
        expect(statusTag.closest('td'), label).toBe(roleCell);
        const statusBox = textBox(statusTag, statusText);
        const cell = contentBox(roleCell);
        expect(statusBox.width, label).toBeGreaterThan(0);
        expect.soft(statusBox.left, label).toBeGreaterThanOrEqual(cell.left);
        expect.soft(statusBox.right, label).toBeLessThanOrEqual(cell.right);
        expectWholeTextVisible(statusTag, statusText, label);
        expect
          .soft(overlaps(statusBox, textBox(roleLabel, i18n._(role))), `${label} over the role`)
          .toBe(false);
      }
    }
  });

  test('keeps the address readable on a phone when a re-invitation shows a former member’s name', async ({
    signal,
  }) => {
    restoreViewportAfterTest();
    await addAppStylesheet();
    await resizeViewport(320, signal);
    mountMembersPage({
      ...DIRECTORY,
      invitations: [
        {
          kind: 'workspace',
          id: 'inv_returning',
          email: 'gone@acme.test',
          role: 'member',
          status: 'expired',
          createdAt: '2026-10-02T12:00:00.000Z',
          expiresAt: '2026-11-01T12:00:00.000Z',
          brains: [],
        },
      ],
    });

    const row = within(await screen.findByRole('row', { name: /Gone Person/ }));
    expect(row.getByText('Expired', { exact: true })).toBeVisible();
    await document.fonts.ready;
    expectWholeTextVisible(
      row.getByText(/gone@acme\.test/),
      'gone@acme.test',
      'visible identifying email in the named row',
    );
  });

  test('keeps an invitation’s status beside its name and its role in its own cell on a wide screen', async ({
    signal,
  }) => {
    restoreViewportAfterTest();
    await resizeViewport(1440, signal);
    mountMembersPage(DIRECTORY);
    await screen.findByText('old@elsewhere.test');

    for (const [address, status, role] of [
      ['lee@acme.test', 'Invited', 'Admin'],
      ['old@elsewhere.test', 'Expired', 'Member'],
    ] as const) {
      const row = within(memberRow(address));
      const nameCell = row.getByText(address, { selector: 'span' }).closest('td');
      const roleCell = row.getByText(role, { exact: true }).closest('td');
      expect(nameCell).not.toBeNull();
      expect(roleCell).not.toBe(nameCell);
      expect(row.getByText(status, { exact: true }).closest('td'), address).toBe(nameCell);
    }
  });

  test('Owner and invited roles use the same typography and alignment as editable roles', async () => {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
    onTestFinished(() => stylesheet.remove());
    mountMembers(DIRECTORY);

    const editable = await screen.findByRole('button', {
      name: 'Admin, role for Maya Chen',
    });
    const owner = within(memberRow(SETTINGS_API_ACCOUNT.name)).getByText('Owner');
    const invited = within(memberRow('lee@acme.test')).getByText('Admin');
    const typography = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight, style.color];
    };
    const textInset = (element: HTMLElement) => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
      if (text === null) throw new Error('Role text missing');
      const cell = element.closest('td');
      if (cell === null) throw new Error('Role cell missing');
      const range = document.createRange();
      range.selectNodeContents(text);
      return range.getBoundingClientRect().left - cell.getBoundingClientRect().left;
    };

    for (const readOnly of [owner, invited]) {
      expect(typography(readOnly)).toEqual(typography(editable));
      expect(textInset(readOnly)).toBe(textInset(editable));
      expect(readOnly.closest('button')).toBeNull();
    }
  });

  test('lists active members with your own row first and tagged, then open invites with their state and dates, then people who left marked Deactivated', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: NOV_9_3PM });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    mountMembers(DIRECTORY);

    await screen.findByRole('table', { name: 'Members' });
    const rows = shownRows();
    expect(rows).toHaveLength(6);
    expect(rows[0]).toContain(SETTINGS_API_ACCOUNT.email);
    expect(rows[0]).toContain('You');
    expect(rows[3]).toContain('lee@acme.test');
    expect(rows[3]).toContain('Invited');
    expect(rows[3]).toContain('Invited Oct 20 · Expires Nov 3');
    expect(rows[3]).toContain('Admin');
    expect(rows[4]).toContain('old@elsewhere.test');
    expect(rows[4]).toContain('Expired');
    expect(rows[4]).toContain('Invited Sep 1 · Expired Sep 15');
    expect(rows[5]).toContain('Gone PersonDeactivated');
    expect(rows[5]).toContain('gone@acme.test');
    expect(
      within(memberRow('Gone Person')).getByRole('button', {
        name: 'More actions for Gone Person',
      }),
    ).toBeTruthy();
    expect(rows.join('\n')).not.toContain('joined@acme.test');
  });

  test('an invite row says when it was sent, when it was last resent and when it expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: NOV_9_3PM });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const now = NOV_9_3PM;
    const resentAt = (at: number) => new Date(at + 30 * DAY_MS).toISOString();
    const invite = (email: string, createdAt: string, expiresAt: string, expired = false) => ({
      kind: 'workspace' as const,
      id: `inv_${email}`,
      email,
      role: 'member' as const,
      status: expired ? ('expired' as const) : ('pending' as const),
      createdAt,
      expiresAt,
      brains: [],
    });
    mountMembers({
      ...ACME,
      memberSentInvitationIds: [],
      invitations: [
        invite(
          'fresh@acme.test',
          '2026-11-03T12:00:00.000Z',
          resentAt(Date.parse('2026-11-03T12:00:00.000Z')),
        ),
        invite('seconds@acme.test', new Date(now - 10_000).toISOString(), resentAt(now - 5_000)),
        invite('minutes@acme.test', '2026-11-03T12:00:00.000Z', resentAt(now - 2 * 60_000)),
        invite('today@acme.test', '2026-11-02T12:00:00.000Z', resentAt(now - 2 * 3_600_000)),
        invite('days@acme.test', '2026-11-01T12:00:00.000Z', resentAt(now - 4 * DAY_MS)),
        invite('older-lifetime@acme.test', '2026-10-31T12:00:00.000Z', '2026-11-14T12:00:00.000Z'),
        invite('lapsed@acme.test', '2025-12-20T12:00:00.000Z', '2026-01-19T12:00:00.000Z', true),
        invite(
          'lapsed-resent@acme.test',
          '2026-10-01T12:00:00.000Z',
          resentAt(Date.parse('2026-10-05T12:00:00.000Z')),
          true,
        ),
      ],
    });

    await screen.findByRole('table', { name: 'Members' });
    const detail = (email: string) => {
      const text = memberRow(email).textContent ?? '';
      return text.slice(text.search(/(Invited|Resent) /));
    };
    expect(detail('fresh@acme.test')).toMatch(/^Invited Nov 3 · Expires Dec 3/);
    expect(memberRow('fresh@acme.test').textContent).not.toContain('Resent');
    expect(detail('seconds@acme.test')).toMatch(/^Resent just now · Expires Dec 9/);
    expect(detail('minutes@acme.test')).toMatch(/^Resent 2 min ago · Expires Dec 9/);
    expect(detail('today@acme.test')).toMatch(
      /^Resent today at \d{1,2}:\d{2}\s?[AP]M · Expires Dec 9/,
    );
    expect(detail('days@acme.test')).toMatch(/^Resent Nov 5 · Expires Dec 5/);
    expect(detail('older-lifetime@acme.test')).toMatch(/^Invited Oct 31 · Expires Nov 14/);
    expect(detail('lapsed@acme.test')).toMatch(/^Invited Dec 20, 2025 · Expired Jan 19/);
    expect(detail('lapsed-resent@acme.test')).toMatch(/^Resent Oct 5 · Expired Nov 4/);
    for (const email of [
      'minutes@acme.test',
      'today@acme.test',
      'days@acme.test',
      'lapsed-resent@acme.test',
    ])
      expect(memberRow(email).textContent).not.toContain('Invited ');
  });

  test('search narrows members and invites by name or email together', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Company access' })).toBeNull(),
    );
    const search = screen.getByRole('searchbox', { name: 'Find a member' });

    await h.user.type(search, 'CHEN');
    expect(shownRows()).toEqual([expect.stringContaining('maya@acme.test')]);

    await h.user.clear(search);
    await h.user.type(search, 'acme.test');
    expect(shownRows()).toEqual([
      expect.stringContaining('maya@acme.test'),
      expect.stringContaining('priya@acme.test'),
      expect.stringContaining('lee@acme.test'),
      expect.stringContaining('gone@acme.test'),
    ]);

    await h.user.clear(search);
    await h.user.type(search, 'elsewhere');
    expect(shownRows()).toEqual([expect.stringContaining('old@elsewhere.test')]);
  });

  test('a search that matches nobody shows the empty state instead of the table', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Company access' })).toBeNull(),
    );

    await h.user.type(screen.getByRole('searchbox', { name: 'Find a member' }), 'zzz');

    expect(screen.getAllByRole('status').map((status) => status.textContent)).toContain(
      'No matching members',
    );
    expect(screen.queryByRole('table')).toBeNull();
  });

  test('a person whose membership status this version does not know stays listed and searchable, with nothing to change', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      members: [
        ...(DIRECTORY.members ?? []),
        {
          userId: 'user_kim',
          name: 'Kim Park',
          email: 'kim@acme.test',
          role: 'member',
          status: 'suspended',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          decisions: {
            capabilities: {
              changeRole: {
                allowed: true,
                reasons: [],
                assignableRoles: ['owner', 'admin', 'member'],
              },
              remove: { allowed: true, reasons: [] },
            },
          },
        },
      ],
    });
    await screen.findByRole('table', { name: 'Members' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Company access' })).toBeNull(),
    );

    await h.user.type(screen.getByRole('searchbox', { name: 'Find a member' }), 'kim@acme.test');

    expect(shownRows()).toEqual([expect.stringContaining('kim@acme.test')]);
    const rows = within(screen.getByRole('table', { name: 'Members' }))
      .getAllByRole('row')
      .slice(1)
      .map((row) => ({
        role: within(row).getAllByRole('cell')[1]?.textContent,
        actions: within(row).queryAllByRole('button').length,
      }));
    expect(rows).toEqual([{ role: 'Member', actions: 0 }]);
  });

  test('a member whose only assignable role this version does not know shows their role without a menu', async () => {
    mountMembers({
      ...DIRECTORY,
      members: (DIRECTORY.members ?? []).map((member) =>
        member.userId === 'user_priya'
          ? {
              ...member,
              decisions: {
                capabilities: {
                  changeRole: { allowed: true, reasons: [], assignableRoles: ['billing'] },
                  remove: { allowed: true, reasons: [] },
                },
              },
            }
          : member,
      ),
    });

    await screen.findByRole('button', { name: 'Admin, role for Maya Chen' });
    expect(screen.queryByRole('button', { name: 'Member, role for Priya Rao' })).toBeNull();
    expect(within(memberRow('Priya Rao')).getByText('Member')).toBeTruthy();
  });

  test('a member whose role this version does not know has a role menu named for them alone', async () => {
    mountMembers({
      ...DIRECTORY,
      members: [
        ...(DIRECTORY.members ?? []),
        {
          userId: 'user_kim',
          name: 'Kim Park',
          email: 'kim@acme.test',
          role: 'billing',
          status: 'active',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          decisions: {
            capabilities: {
              changeRole: { allowed: true, reasons: [], assignableRoles: ['member'] },
              remove: { allowed: true, reasons: [] },
            },
          },
        },
      ],
    });
    await screen.findByRole('button', { name: 'Admin, role for Maya Chen' });

    expect(
      within(memberRow('Kim Park')).getByRole('button', { name: 'Role for Kim Park' }),
    ).toBeTruthy();
  });

  test('a reader the server refuses the list to sees the unavailable state', async () => {
    mountMembers({ ...DIRECTORY, role: 'member' });

    expect((await screen.findByRole('alert')).textContent).toContain('unavailable');
    expect(screen.queryByRole('table')).toBeNull();
  });

  test('the invites list failing on its own still shows the unavailable state', async () => {
    const gate = mountGate();
    const h = mountMembers(DIRECTORY, gate);
    h.fake.failNext('workspaces.invitations.list', { status: 403 });
    gate.show();

    expect((await screen.findByRole('alert')).textContent).toContain('unavailable');
    expect(screen.queryByRole('table')).toBeNull();
  });
});

const AS_MEMBER: SettingsApiWorkspaceSeed = {
  ...DIRECTORY,
  role: 'member',
  members: (DIRECTORY.members ?? []).map((person) =>
    person.userId === SETTINGS_API_ACCOUNT.userId ? { ...person, role: 'member' } : person,
  ),
};

function mountDirectory(
  workspace: SettingsApiWorkspaceSeed = AS_MEMBER,
  gate = ALWAYS_SHOWN,
  callbacks: Partial<Pick<WorkspaceMembersSectionProps, 'left'>> = {},
  options: Omit<SettingsApiOptions, 'workspaces'> = {},
) {
  return mountSettingsSection(
    ({ host }) => (
      <Gated gate={gate}>
        <ListedWorkspace
          host={host}
          accountId={SETTINGS_API_ACCOUNT.userId}
          workspaceId={workspace.workspaceId}
        >
          {(entry) => (
            <WorkspaceMemberDirectorySection
              host={host}
              scope={{
                layer: 'workspace',
                accountId: SETTINGS_API_ACCOUNT.userId,
                workspaceId: workspace.workspaceId,
              }}
              entry={entry}
              left={callbacks.left ?? (() => undefined)}
              unavailable={({ retry }) => (
                <div role="alert">
                  unavailable
                  <Button onClick={retry}>Retry</Button>
                </div>
              )}
            />
          )}
        </ListedWorkspace>
      </Gated>
    ),
    { ...options, workspaces: [workspace] },
  );
}

describe("WorkspaceMemberDirectorySection: a member's view of Members", () => {
  test('a member can leave from their own row, and only their own row offers it', async () => {
    const left = vi.fn();
    const h = mountDirectory(AS_MEMBER, ALWAYS_SHOWN, { left });
    await screen.findByRole('table', { name: 'Members' });
    expect(screen.queryByRole('button', { name: 'More actions for Priya Rao' })).toBeNull();

    await h.user.click(
      screen.getByRole('button', { name: `More actions for ${SETTINGS_API_ACCOUNT.name}` }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Leave workspace' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await vi.waitFor(() => expect(left).toHaveBeenCalledTimes(1));
    expect(requestsFor(h.fake, 'workspaces.leave')).toHaveLength(1);
    expect(await screen.findByRole('dialog', { name: 'You left Acme' })).toBeTruthy();
  });

  test('shows no role for a workspace role this version does not know', async () => {
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    h.fake.replaceEveryAnswer('workspaces.members.list', {
      items: [
        {
          user: {
            userId: SETTINGS_API_ACCOUNT.userId,
            name: SETTINGS_API_ACCOUNT.name,
            email: SETTINGS_API_ACCOUNT.email,
            image: null,
          },
          role: 'member',
          status: 'active',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          capabilities: {
            changeRole: { allowed: false, reasons: ['insufficient_role'], assignableRoles: [] },
            remove: { allowed: false, reasons: ['insufficient_role'] },
          },
        },
        {
          user: {
            userId: 'user_kim_0000000000000000000000000',
            name: 'Kim',
            email: 'kim@acme.test',
            image: null,
          },
          role: 'billing',
          status: 'active',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          capabilities: {
            changeRole: { allowed: false, reasons: ['insufficient_role'], assignableRoles: [] },
            remove: { allowed: false, reasons: ['insufficient_role'] },
          },
        },
      ],
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    await vi.waitFor(() => expect(shownRows().join('\n')).toContain('kim@acme.test'));
    const roleOf = (name: string) => within(memberRow(name)).getAllByRole('cell')[1]?.textContent;
    expect(roleOf(SETTINGS_API_ACCOUNT.name)).toBe('Member');
    expect(roleOf('Kim')).toBe('');
  });

  test('lists the active members and their roles with your own row first, and nothing to change but leaving', async () => {
    const h = mountDirectory();

    await screen.findByRole('table', { name: 'Members' });
    const rows = shownRows();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain(SETTINGS_API_ACCOUNT.email);
    expect(rows[0]).toContain('You');
    expect(rows[0]).toContain('Member');
    expect(rows[1]).toContain('maya@acme.test');
    expect(rows[1]).toContain('Admin');
    expect(rows[2]).toContain('priya@acme.test');
    expect(rows[2]).toContain('Member');
    expect(rows.join('\n')).not.toContain('gone@acme.test');
    expect(rows.join('\n')).not.toContain('lee@acme.test');
    expect(
      screen
        .queryAllByRole('button', { name: /More actions|Invite/ })
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([`More actions for ${SETTINGS_API_ACCOUNT.name}`]);
    await h.settled();
    expect(
      requestsFor(h.fake, 'workspaces.members.list').map((request) => request.params.status),
    ).toEqual(['active']);
    expect(requestsFor(h.fake, 'workspaces.invitations.list')).toEqual([]);
    expect(requestsFor(h.fake, 'workspaces.companyDomains.list')).toEqual([]);
  });

  test('search narrows the list by name or email, and a search that matches nobody says so', async () => {
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    const search = screen.getByRole('searchbox', { name: 'Find a member' });

    await h.user.type(search, 'CHEN');
    expect(shownRows()).toEqual([expect.stringContaining('maya@acme.test')]);

    await h.user.clear(search);
    await h.user.type(search, 'zzz');
    expect(screen.getAllByRole('status').map((status) => status.textContent)).toContain(
      'No matching members',
    );
    expect(screen.queryByRole('table')).toBeNull();
  });

  test('a failed read shows the unavailable state, and retrying lists the members', async () => {
    const gate = mountGate();
    const h = mountDirectory(AS_MEMBER, gate);
    h.fake.failNext('workspaces.members.list', { status: 403 });
    gate.show();

    const problem = await screen.findByRole('alert');
    expect(problem.textContent).toContain('unavailable');
    await h.user.click(within(problem).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('table', { name: 'Members' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a loaded directory keeps its rows and an open Leave confirmation when a refresh answers that a permission change is pending', async () => {
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    await h.user.click(
      screen.getByRole('button', { name: `More actions for ${SETTINGS_API_ACCOUNT.name}` }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Leave workspace' }));
    await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    const readsBefore = requestsFor(h.fake, 'workspaces.members.list').length;
    onTestFinished(
      h.fake.failEvery('workspaces.members.list', {
        status: 503,
        data: { reason: 'membership_pending', retryable: true },
      }),
    );

    await h.queries.invalidateQueries({
      queryKey: workspaceActiveMembersReadOptions(async () => h.host, {
        accountId: SETTINGS_API_ACCOUNT.userId,
        workspaceId: AS_MEMBER.workspaceId,
      }).queryKey,
    });

    expect(requestsFor(h.fake, 'workspaces.members.list').length).toBeGreaterThan(readsBefore);
    expect(await screen.findByText(PENDING_MEMBER_EXPLANATION)).toBeVisible();
    const dialog = screen.getByRole('alertdialog', { name: 'Leave Acme?' });
    expect(screen.getByRole('table', { name: 'Members', hidden: true })).toBeVisible();

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(shownRows()).toHaveLength(3);
    expect(screen.getByText(PENDING_MEMBER_EXPLANATION)).toBeVisible();
  });

  test('a loaded directory clears the pending explanation by itself and keeps its rows once a pending refresh settles', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => vi.useRealTimers());
    const h = mountDirectory();
    const advance = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    };
    await vi.waitFor(async () => {
      await advance();
      expect(shownRows()).toHaveLength(3);
    });
    const settlePending = h.fake.failEvery('workspaces.members.list', {
      status: 503,
      data: { reason: 'membership_pending', retryable: true },
    });
    onTestFinished(settlePending);
    void h.queries.invalidateQueries({
      queryKey: workspaceActiveMembersReadOptions(async () => h.host, {
        accountId: SETTINGS_API_ACCOUNT.userId,
        workspaceId: AS_MEMBER.workspaceId,
      }).queryKey,
    });
    await vi.waitFor(async () => {
      await advance();
      expect(screen.getByText(PENDING_MEMBER_EXPLANATION)).toBeVisible();
    });
    expect(shownRows()).toHaveLength(3);

    settlePending();
    const readsAtSettlement = requestsFor(h.fake, 'workspaces.members.list').length;
    await vi.waitFor(async () => {
      await advance();
      expect(requestsFor(h.fake, 'workspaces.members.list').length).toBeGreaterThan(
        readsAtSettlement,
      );
      expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
    });
    expect(screen.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(shownRows()).toHaveLength(3);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('WorkspaceMembersSection: returning members', () => {
  test.each(['', 'gone@acme.test', '  GONE@ACME.TEST  ', 'Gone Person'])(
    'shows a returning invitation email once and keeps its dates for name %j',
    async (name) => {
      const h = mountMembers({
        ...DIRECTORY,
        members: DIRECTORY.members?.map((member) =>
          member.userId === 'user_gone' ? { ...member, name } : member,
        ),
        invitations: [
          {
            kind: 'workspace',
            id: 'inv_returning',
            email: 'gone@acme.test',
            role: 'member',
            status: 'pending',
            createdAt: '2026-10-20T12:00:00.000Z',
            expiresAt: '2026-11-03T12:00:00.000Z',
            brains: [],
          },
        ],
      });
      await screen.findByRole('table', { name: 'Members' });
      await h.settled();
      const row = screen.getByRole('row', { name: /gone@acme\.test/i });
      const cell = within(row).getAllByRole('cell')[0];
      expect(cell?.textContent?.match(/gone@acme\.test/gi)).toHaveLength(1);
      expect(within(row).getByText(/Invited Oct 20 · Expires Nov 3/)).toBeVisible();
      if (name === 'Gone Person') expect(within(row).getByText(name)).toBeVisible();
    },
  );

  test('a fresh invitation replaces the deactivated row, stays searchable by name, and cancellation restores it', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await h.user.click(screen.getByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'Gone@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await screen.findByRole('dialog', { name: 'Invite sent to Gone@acme.test' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await screen.findByRole('row', { name: /Gone Person.*Invited/ });
    const returningRows = () => shownRows().filter((row) => /gone@acme.test/i.test(row));
    await vi.waitFor(() => expect(returningRows()).toHaveLength(1));
    expect(returningRows()[0]).toMatch(/Gone Person.*Invited/);
    expect(returningRows()[0]).not.toContain('Deactivated');

    await h.user.type(screen.getByRole('searchbox', { name: 'Find a member' }), 'Gone Person');
    expect(returningRows()).toHaveLength(1);
    await openRowAction(h, 'Gone Person', 'Cancel invitation');
    const cancel = await screen.findByRole('alertdialog', {
      name: 'Cancel the invitation for gone@acme.test?',
    });
    await h.user.click(within(cancel).getByRole('button', { name: 'Cancel invitation' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(returningRows()).toHaveLength(1);
    await vi.waitFor(() => expect(returningRows()[0]).toContain('Deactivated'));
    await openRowAction(h, 'Gone Person', 'Invite again');
    const reinvite = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(invitee(reinvite, 'gone@acme.test')).toBeVisible();
    await h.user.click(within(reinvite).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'More actions for Gone Person' }),
      ),
    );
  });

  test('Invite again opens the existing form and returns focus to search after the row becomes invited', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await openRowAction(h, 'Gone Person', 'Invite again');
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(
      within(invitee(dialog, 'gone@acme.test')).getByRole('combobox', {
        name: 'Workspace role for gone@acme.test',
      }),
    ).toHaveTextContent('Member');
    expect(dialog).toHaveAccessibleDescription(
      "They'll regain workspace access after accepting this invitation.",
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await screen.findByRole('dialog', { name: 'Invite sent to gone@acme.test' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() => {
      const rows = shownRows().filter((row) => row.includes('gone@acme.test'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(/Gone Person.*Invited/);
      expect(rows[0]).not.toContain('Deactivated');
    });
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a member' })),
    );
  });

  test('the invite form states the seat cost in a subscribed workspace and explains it on press', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
      billing: { status: 'subscribed', endsAt: null },
    });
    await screen.findByRole('table', { name: 'Members' });
    await openRowAction(h, 'Gone Person', 'Invite again');
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(within(dialog).getByTestId('invite-seat-notice').textContent).toBe(
      'Each person who accepts adds a paid seat.',
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'How seats are billed' }));
    expect(
      await screen.findByText(
        'A seat is added when someone accepts an invite or joins with an approved email domain, and charged when they join for the rest of the billing period, prorated.',
      ),
    ).toBeVisible();
  });

  test('the invite form says nothing about seats in a workspace with no subscription', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await openRowAction(h, 'Gone Person', 'Invite again');
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(within(dialog).queryByTestId('invite-seat-notice')).toBeNull();
  });

  test('returning-member guidance shows while the returning member is on the list', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await openRowAction(h, 'Gone Person', 'Invite again');
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.click(
      within(invitee(dialog, 'gone@acme.test')).getByRole('button', {
        name: 'Remove gone@acme.test',
      }),
    );
    await h.user.type(inviteField(dialog), 'new-person@acme.test{Enter}');
    expect(dialog).not.toHaveAccessibleDescription();
    await h.user.type(inviteField(dialog), ' GONE@acme.test {Enter}');
    expect(dialog).toHaveAccessibleDescription(
      "They'll regain workspace access after accepting this invitation.",
    );
  });

  test('an expired re-invitation keeps one named row and can be resent', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      invitations: [
        {
          kind: 'workspace',
          id: 'inv_returning',
          email: 'GONE@acme.test',
          role: 'member',
          status: 'expired',
          createdAt: '2026-10-02T12:00:00.000Z',
          expiresAt: '2026-10-16T12:00:00.000Z',
          brains: [],
        },
      ],
    });
    await screen.findByRole('table', { name: 'Members' });
    await h.user.type(screen.getByRole('searchbox', { name: 'Find a member' }), 'Gone Person');
    expect(shownRows()).toHaveLength(1);
    expect(shownRows()[0]).toContain('Expired');
    await openRowAction(h, 'Gone Person', 'Resend invite');
    await vi.waitFor(() => {
      expect(within(memberRow('Gone Person')).getByText('Invited', { exact: true })).toBeTruthy();
      expect(within(memberRow('Gone Person')).queryByText('Expired', { exact: true })).toBeNull();
    });
    expect(shownRows()).toHaveLength(1);
  });

  test('a reader who cannot invite has no Invite again action', async () => {
    mountMembers({ ...DIRECTORY, canInviteMembers: false });
    const row = await screen.findByRole('row', { name: /Gone Person/ });
    expect(within(row).queryByRole('button')).toBeNull();
  });
});

describe('WorkspaceMembersSection: inviting someone', () => {
  test('sends the invite as a member, confirms it and lists the new invite', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();

    await h.user.type(inviteField(dialog), 'jordan');
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();
    await h.user.type(inviteField(dialog), '@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    expect(
      await screen.findByRole('dialog', { name: 'Invite sent to jordan@acme.test' }),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Invite' })),
    );
    const sent = h.fake.requests.find(
      (request) => request.operation === 'workspaces.invitations.create',
    );
    expect(sent?.body).toMatchObject({ email: 'jordan@acme.test', role: 'member' });
    await vi.waitFor(() =>
      expect(shownRows()).toContainEqual(
        expect.stringMatching(/jordan@acme\.test.*Invited.*Member/),
      ),
    );
  });

  test('a new invite shows no resend, and resending it seconds later shows it was just resent', async () => {
    const h = mountMembers();
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'sam@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    expect(
      await screen.findByRole('dialog', { name: 'Invite sent to sam@acme.test' }),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() => expect(memberRow('sam@acme.test').textContent).toContain('Invited '));
    expect(memberRow('sam@acme.test').textContent).not.toContain('Resent');

    await openRowAction(h, 'sam@acme.test', 'Resend invite');

    expect(
      await screen.findByRole('dialog', { name: 'Invite resent to sam@acme.test' }),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(memberRow('sam@acme.test').textContent).toContain('Resent just now'),
    );
    expect(memberRow('sam@acme.test').textContent).not.toContain('Invited ');
  });

  test('an invite or resend whose email did not send says so and offers its link to copy, instead of saying it was sent', async () => {
    const h = mountMembers();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    h.fake.invitationEmail = 'failed';
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'sam@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: "Invitation created, but the email didn't send. Copy the link to share it.",
          description: 'sam@acme.test',
        },
      ]),
    );
    expect(screen.queryByRole('dialog', { name: 'Invite sent to sam@acme.test' })).toBeNull();
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await h.user.click(screen.getByRole('button', { name: 'Copy link' }));
    await vi.waitFor(() =>
      expect(written.mock.calls).toEqual([['https://cloud.test/invitations/inv_fake_4']]),
    );

    h.fake.invitationEmail = 'off';
    await openRowAction(h, 'sam@acme.test', 'Resend invite');
    expect(
      await screen.findByText(
        "Invitation renewed, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Invite resent to sam@acme.test' })).toBeNull();
  });

  test('invites or a resend whose email delivery this version does not know say the email was not confirmed and offer each link to copy', async () => {
    const h = mountMembers();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    h.fake.invitationEmail = 'queued';
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'sam@acme.test{Enter}');
    await h.user.type(inviteField(dialog), 'rae@acme.test{Enter}');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 2 invites' }));
    const unconfirmed =
      "Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.";
    await vi.waitFor(() =>
      expect(
        shownToasts().toSorted((a, b) => (a.description ?? '').localeCompare(b.description ?? '')),
      ).toEqual([
        { type: 'warning', title: unconfirmed, description: 'rae@acme.test' },
        { type: 'warning', title: unconfirmed, description: 'sam@acme.test' },
      ]),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    const copies = screen.getAllByRole('button', { name: 'Copy link' });
    expect(copies).toHaveLength(2);
    await h.user.click(copies[0]);
    await vi.waitFor(() => expect(written).toHaveBeenCalledOnce());
    expect([
      'https://cloud.test/invitations/inv_fake_4',
      'https://cloud.test/invitations/inv_fake_5',
    ]).toContain(written.mock.calls[0]?.[0]);

    await openRowAction(h, 'sam@acme.test', 'Resend invite');
    expect(
      await screen.findByText(
        "Invitation renewed, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Invite resent to sam@acme.test' })).toBeNull();
  });

  test('the email of an active member is listed as already in the workspace and sends nothing, while a removed member can be invited', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'Priya@acme.test{Enter}');

    const member = invitee(dialog, 'Priya Rao');
    await expect
      .element(page.elementLocator(member).getByText('Already in Acme', { exact: true }))
      .toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();
    await h.user.type(inviteField(dialog), '{Enter}');
    expect(requestsFor(h.fake, 'workspaces.invitations.create')).toEqual([]);

    await h.user.type(inviteField(dialog), 'gone@acme.test{Enter}');
    expect(
      page
        .elementLocator(invitee(dialog, 'gone@acme.test'))
        .getByText('Already in Acme', { exact: true })
        .query(),
    ).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Send 1 invite' })).toBeEnabled();
  });

  test('an invite the server refuses because the person is already a member says so in the dialog', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    h.fake.failNext('workspaces.invitations.create', {
      status: 409,
      data: { reason: 'recipient_is_member', retryable: false },
    });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'jordan@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Not sent: jordan@acme.test is already a member of this workspace.',
    );
    expect(screen.queryByRole('dialog', { name: 'Invite sent to jordan@acme.test' })).toBeNull();
  });

  test('an invite over the daily limit says when it can be sent again and keeps the dialog filled in', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    h.fake.failNext('workspaces.invitations.create', {
      status: 409,
      data: {
        reason: 'invitation_limit',
        retryable: true,
        limit: 'workspace',
        maximum: 50,
        retryAt: '2026-11-02T12:00:00.000Z',
      },
    });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'jordan@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('this workspace reached its limit of 50 invitations');
    expect(alert.textContent).toContain('Try again after Nov 2, 2026');
    expect(invitee(dialog, 'jordan@acme.test').contains(alert)).toBe(true);
    expect(screen.getByRole('table', { name: 'Members', hidden: true }).textContent).not.toContain(
      'jordan@acme.test',
    );
  });

  test.each([
    ['without a reason', { status: 403 }],
    [
      'by a rule on the capability',
      {
        status: 409,
        data: {
          reason: 'company_domain_required',
          retryable: false,
          reasons: ['company_domain_required'],
        },
      },
    ],
  ])(
    'an invite refused %s also reports the refusal outside the dialog, which a permission refresh can close',
    async (_, failure) => {
      const h = mountMembers(DIRECTORY);
      await screen.findByRole('table', { name: 'Members' });
      h.fake.failNext('workspaces.invitations.create', failure);

      await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
      const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
      await h.user.type(inviteField(dialog), 'jordan@acme.test');
      await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

      const reported = await screen.findAllByText(
        'Not sent: you cannot invite people to this workspace.',
      );
      expect(reported).toHaveLength(1);
      expect(dialog.contains(reported[0] ?? null)).toBe(false);
      await vi.waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
      );
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole('searchbox', { name: 'Find a member' }),
        ),
      );
    },
  );

  test('a reader the server does not let invite sees no Invite button', async () => {
    mountMembers({ ...DIRECTORY, canInviteMembers: false });

    await screen.findByRole('table', { name: 'Members' });
    expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull();
  });
});

function inviteField(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('textbox', { name: 'Add people by email' });
}

function invitee(dialog: HTMLElement, text: string): HTMLElement {
  const row = within(within(dialog).getByRole('list', { name: 'People to invite' }))
    .getAllByRole('listitem')
    .find((item) => item.textContent?.toLowerCase().includes(text.toLowerCase()));
  if (row === undefined) throw new Error(`no invitee row for ${text}`);
  return row;
}

function requestsFor(fake: SettingsApiFake, operation: string) {
  return fake.requests.filter((request) => request.operation === operation);
}

async function openRowAction(h: ReturnType<typeof mountMembers>, person: string, item: string) {
  await h.user.click(
    await screen.findByRole('button', {
      name: `More actions for ${person}`,
    }),
  );
  await h.user.click(await screen.findByRole('menuitem', { name: item }));
}

describe('WorkspaceMembersSection: inviting with a role', () => {
  test('someone who manages members invites with the role they choose, and the invite lists that role', async () => {
    const h = mountMembers();

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'jordan@acme.test{Enter}');
    await h.user.click(
      within(dialog).getByRole('combobox', { name: 'Workspace role for jordan@acme.test' }),
    );
    await h.user.click(await screen.findByRole('option', { name: 'Admin' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    expect(
      await screen.findByRole('dialog', { name: 'Invite sent to jordan@acme.test' }),
    ).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.invitations.create').map((r) => r.body)).toEqual([
      expect.objectContaining({ email: 'jordan@acme.test', role: 'admin' }),
    ]);
    await vi.waitFor(() =>
      expect(screen.getByRole('row', { name: /jordan@acme\.test/ }).textContent).toContain('Admin'),
    );
  });

  test('an address that already has a pending invitation is listed as already invited, and creates no second one', async () => {
    const h = mountMembers();

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'Lee@acme.test{Enter}');

    expect(
      within(invitee(dialog, 'lee@acme.test')).getByText(
        'Already invited. You can resend it from Members.',
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();
    expect(requestsFor(h.fake, 'workspaces.invitations.create')).toEqual([]);
  });

  test('a refusal to invite as Admin after losing member management re-reads access, and the invite actions are then gone', async () => {
    const h = mountMembers();
    await screen.findByRole('button', { name: 'More actions for lee@acme.test' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.type(inviteField(dialog), 'jordan@acme.test{Enter}');
    await h.user.click(
      within(dialog).getByRole('combobox', { name: 'Workspace role for jordan@acme.test' }),
    );
    await h.user.click(await screen.findByRole('option', { name: 'Admin' }));
    h.fake.workspaces = h.fake.workspaces.map((entry) =>
      withWorkspaceGrants(entry, { canManageMembers: false }),
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    const reported = await screen.findByText(
      'Not sent: you cannot invite people to this workspace.',
    );
    expect(dialog.contains(reported)).toBe(false);
    expect(requestsFor(h.fake, 'workspaces.invitations.create').map((r) => r.body)).toEqual([
      expect.objectContaining({ email: 'jordan@acme.test', role: 'admin' }),
    ]);
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: 'More actions for lee@acme.test' })).toBeNull(),
    );
  });
});

describe("WorkspaceMembersSection: a pending invitation's menu", () => {
  test('resending sends that invite again, confirms it, and the row then says it was just resent', async () => {
    const h = mountMembers();
    await screen.findByRole('table', { name: 'Members' });
    expect(memberRow('lee@acme.test').textContent).not.toContain('Resent');

    await openRowAction(h, 'lee@acme.test', 'Resend invite');

    expect(
      await screen.findByRole('dialog', { name: 'Invite resent to lee@acme.test' }),
    ).toBeTruthy();
    expect(
      requestsFor(h.fake, 'workspaces.invitations.resend').map((r) => r.params.invitationId),
    ).toEqual(['inv_from_owner']);
    await vi.waitFor(() =>
      expect(memberRow('lee@acme.test').textContent).toContain('Resent just now'),
    );
    expect(memberRow('lee@acme.test').textContent).not.toContain('Invited ');
  });

  test('an unfamiliar resend reply leaves delivery unconfirmed without offering a link or retrying', async () => {
    const h = mountMembers();
    h.fake.replaceEveryAnswer('workspaces.invitations.resend', { kind: 'collection' });
    await screen.findByRole('table', { name: 'Members' });

    await openRowAction(h, 'lee@acme.test', 'Resend invite');

    const warning = await screen.findByRole('dialog', {
      name: "It isn't clear whether the invite to lee@acme.test was resent. Its row shows when it was last resent.",
    });
    expect(within(warning).queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(requestsFor(h.fake, 'workspaces.invitations.resend')).toHaveLength(1);
  });

  test.each([
    [
      'inviter_resends',
      100,
      /Not resent: you reached your limit of 100 resends an hour\. Try again after/,
    ],
    [
      'email_resends',
      10,
      /Not resent: this address reached its limit of 10 resends an hour\. Try again after/,
    ],
  ] as const)(
    'a resend over the %s hourly limit says when it can be resent',
    async (limit, maximum, shown) => {
      const h = mountMembers();
      h.fake.failNext('workspaces.invitations.resend', {
        status: 409,
        data: {
          reason: 'invitation_limit',
          retryable: true,
          limit,
          maximum,
          retryAt: '2026-11-02T15:30:00.000Z',
        },
      });

      await openRowAction(h, 'lee@acme.test', 'Resend invite');

      expect(await screen.findByText(shown)).toBeTruthy();
    },
  );

  test('a resend answered with a bare conflict names the resend and says an answered invitation leaves the list', async () => {
    const h = mountMembers();
    h.fake.failNext('workspaces.invitations.resend', { status: 409 });

    await openRowAction(h, 'lee@acme.test', 'Resend invite');

    expect(
      await screen.findByText(
        "Couldn't resend the invitation to lee@acme.test. If it was accepted, declined or canceled, it leaves the list. Otherwise, try again.",
      ),
    ).toBeTruthy();
  });

  test("copying an invitation's link puts the link its email carries on the clipboard", async () => {
    const h = mountMembers();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    const link = `${location.origin}/invitations/inv_from_owner`;

    await openRowAction(h, 'lee@acme.test', 'Copy link');

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([{ type: 'success', title: 'Link copied', description: link }]),
    );
    expect(written.mock.calls).toEqual([[link]]);
  });

  test("a refused copy of an invitation's link says so in a red toast", async () => {
    const h = mountMembers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    const written = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await openRowAction(h, 'lee@acme.test', 'Copy link');

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: "Couldn't copy the link", description: null },
      ]),
    );
    expect(written).toHaveBeenCalledTimes(1);
  });

  test('an expired invitation offers Resend and Cancel invitation, not Copy link', async () => {
    const h = mountMembers();

    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for old@acme.test' }),
    );

    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Resend invite', 'Cancel invitation']);
  });

  test("canceling the invitation moves focus to the search box; keeping it returns focus to that row's actions button", async () => {
    const h = mountMembers();
    const actions = await screen.findByRole('button', { name: 'More actions for lee@acme.test' });

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    await h.user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Keep invitation',
      }),
    );
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(actions));
    expect(requestsFor(h.fake, 'workspaces.invitations.delete')).toEqual([]);

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    await h.user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel invitation',
      }),
    );
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a member' })),
    );
  });

  test('a canceled invitation leaves the list as soon as the cancel is confirmed, while the invitations are still being read again', async () => {
    const h = mountMembers();
    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    const dialog = await screen.findByRole('alertdialog');
    const reread = h.fake.hold('workspaces.invitations.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }));
    await reread.reached;

    expect(
      await screen.findByRole('dialog', {
        name: 'Invitation for lee@acme.test canceled',
      }),
    ).toBeTruthy();
    expect(shownRows().some((row) => row.includes('lee@acme.test'))).toBe(false);
  });

  test('a cancel refused for lack of authority says so inside the open confirmation', async () => {
    const h = mountMembers();
    h.fake.failNext('workspaces.invitations.delete', { status: 403 });

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }));

    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      "You can't manage invites in this workspace.",
    );
    expect(screen.getByRole('alertdialog')).toBe(dialog);
  });
});

interface ConfirmationCase {
  readonly name: string;
  readonly workspace: SettingsApiWorkspaceSeed;
  readonly open: (h: ReturnType<typeof mountMembers>) => Promise<void>;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  readonly pending: string;
  readonly operation: SettingsApiOperation;
  readonly done: string;
  readonly unanswered: string;
  readonly tryAgain: string;
  readonly gone: () => boolean;
  readonly keep?: string;
  readonly conflicts?: readonly { readonly status: 409; readonly data?: unknown }[];
  readonly account?: NonNullable<SettingsApiOptions['account']>;
}

const CONFIRMATIONS: readonly ConfirmationCase[] = [
  {
    name: 'Remove a member',
    workspace: DIRECTORY,
    open: (h) => openRowAction(h, 'Priya Rao', 'Remove from workspace'),
    title: 'Remove Priya Rao from Acme?',
    description:
      "They'll lose access to Acme and its brains. Any brains Priya Rao owns alone will move to you.",
    action: 'Remove',
    pending: 'Removing',
    operation: 'workspaces.members.remove',
    done: 'Priya Rao removed',
    unanswered: "It isn't clear whether Priya Rao was removed. Reload the page to check.",
    tryAgain: "Couldn't remove Priya Rao. Try again.",
    gone: () => {
      const row = screen.queryByText('Priya Rao', { selector: 'span' })?.closest('tr');
      return row !== null && row !== undefined && within(row).queryByText('Deactivated') !== null;
    },
  },
  {
    name: 'Cancel an invitation',
    workspace: ACME,
    open: (h) => openRowAction(h, 'lee@acme.test', 'Cancel invitation'),
    title: 'Cancel the invitation for lee@acme.test?',
    description: 'The invitation link stops working.',
    action: 'Cancel invitation',
    pending: 'Canceling',
    operation: 'workspaces.invitations.delete',
    done: 'Invitation for lee@acme.test canceled',
    unanswered:
      "It isn't clear whether the invitation for lee@acme.test was canceled. Reload the page to check.",
    tryAgain: "Couldn't cancel the invitation for lee@acme.test. Try again.",
    gone: () => screen.queryByRole('row', { name: /lee@acme\.test/ }) === null,
    keep: 'Keep invitation',
    conflicts: [{ status: 409 }],
  },
  {
    name: 'Approve a company domain',
    workspace: { ...ACME, companyDomains: [] },
    account: SAM_AT_ACME,
    open: async (h) => {
      await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    },
    title: 'Approve acme.test?',
    description: 'People at acme.test can join without an invitation.',
    action: 'Approve',
    pending: 'Approving',
    operation: 'workspaces.companyDomains.approve',
    done: 'acme.test approved',
    unanswered: "It isn't clear whether acme.test was approved. Try again.",
    tryAgain: "Couldn't approve acme.test. Try again.",
    gone: () => screen.queryByRole('button', { name: 'Approve acme.test' }) === null,
    conflicts: [],
  },
  {
    name: 'Remove a company domain',
    workspace: ACME,
    open: async (h) => {
      await h.user.click(await screen.findByRole('button', { name: 'Remove acme.test' }));
    },
    title: 'Remove acme.test?',
    description:
      "New people at acme.test will need an invitation to join. No one is removed. Members' pending invitations to acme.test are canceled.",
    action: 'Remove',
    pending: 'Removing',
    operation: 'workspaces.companyDomains.remove',
    done: 'acme.test removed',
    unanswered: "It isn't clear whether acme.test was removed. Try again.",
    tryAgain: "Couldn't remove acme.test. Try again.",
    gone: () => screen.queryByRole('button', { name: 'Remove acme.test' }) === null,
    conflicts: [],
  },
];

describe('WorkspaceMembersSection: confirmations', () => {
  test.each(CONFIRMATIONS)(
    '$name asks first, stays open and busy while it is answered, shows a refusal inside, and toasts once it is done',
    async (row) => {
      const h = mountMembers(row.workspace, ALWAYS_SHOWN, row.account);
      const sent = () => requestsFor(h.fake, row.operation).length;

      await row.open(h);
      let dialog = await screen.findByRole('alertdialog', { name: row.title });
      expect(dialog.textContent).toContain(row.description);
      await h.user.click(within(dialog).getByRole('button', { name: row.keep ?? 'Cancel' }));
      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(sent()).toBe(0);

      await row.open(h);
      dialog = await screen.findByRole('alertdialog', { name: row.title });
      const confirm = () => h.user.click(within(dialog).getByRole('button', { name: row.action }));

      for (const failure of row.conflicts ?? [
        { status: 409, data: { reason: 'busy', retryable: true } },
        { status: 409, uncheckedData: { reason: 'something_new', retryable: false } },
      ]) {
        h.fake.failNext(row.operation, failure);
        const before = sent();
        await confirm();
        expect(await within(dialog).findByRole('alert')).toHaveProperty(
          'textContent',
          row.tryAgain,
        );
        expect(sent()).toBe(before + 1);
        expect(screen.getByRole('alertdialog', { name: row.title })).toBe(dialog);
      }

      h.fake.failNext(row.operation, { status: 503 });
      const waiting = h.fake.hold(row.operation);
      await confirm();
      await waiting.reached;
      const busyButton = within(dialog).getByRole('button', { name: row.pending });
      expect(busyButton.getAttribute('aria-busy')).toBe('true');
      await h.user.keyboard('{Escape}');
      expect(screen.getByRole('alertdialog', { name: row.title })).toBe(dialog);
      waiting.release();
      await vi.waitFor(() =>
        expect(within(dialog).getByRole('alert').textContent).toBe(row.tryAgain),
      );

      h.fake.failNext(row.operation, { answer: 'none', applied: false });
      await confirm();
      await vi.waitFor(() =>
        expect(within(dialog).getByRole('alert').textContent).toBe(row.unanswered),
      );

      const answered = h.fake.hold(row.operation);
      await confirm();
      await answered.reached;
      expect(screen.getByRole('alertdialog', { name: row.title })).toBe(dialog);
      answered.release();

      expect(await screen.findByRole('dialog', { name: row.done })).toBeTruthy();
      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await vi.waitFor(() => expect(row.gone()).toBe(true));
      expect(h.fake.violations).toEqual([]);
    },
  );

  test('a confirmation outlives its row: a refusal whose refresh deactivates the person still shows in the open dialog', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const members = h.fake.members.get(DIRECTORY.workspaceId) ?? [];
    const priya = members.findIndex((member) => member.userId === 'user_priya');
    members.splice(priya, 1, {
      ...members[priya],
      status: 'removed',
      removedAt: '2026-11-02T00:00:00.000Z',
    } as (typeof members)[number]);
    h.fake.failNext('workspaces.members.remove', {
      status: 409,
      data: { reason: 'busy', retryable: true },
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    await vi.waitFor(() =>
      expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull(),
    );
    expect(within(memberRow('Priya Rao')).queryByRole('button')).toBeNull();
    expect(screen.getByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' })).toBe(dialog);
    expect(within(dialog).getByRole('alert').textContent).toBe(
      "Couldn't remove Priya Rao. Try again.",
    );
  });

  test('a removal refused because you lost the workspace says it is gone and does not mark the person as removed', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const lost = {
      status: 404,
      message: 'Workspace not found',
      data: { resource: 'workspace' },
    } as const;
    h.fake.failNext('workspaces.members.remove', lost);
    h.fake.failNext('workspaces.members.get', lost);

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'This workspace is no longer available.',
    );
    expect(screen.queryByRole('dialog', { name: 'Priya Rao removed' })).toBeNull();
    expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).toBeNull();
  });

  test('a removed member shows as deactivated as soon as the removal is confirmed, while the members are still being read again', async () => {
    const h = mountMembers(DIRECTORY);
    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const reread = h.fake.hold('workspaces.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await reread.reached;

    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
    expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull();
    expect(within(memberRow('Priya Rao')).queryByRole('button', { name: /role for/ })).toBeNull();
  });

  test('removing someone another administrator already removed keeps their deactivated row while the members are read again', async () => {
    const h = mountMembers(DIRECTORY);
    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const members = h.fake.members.get(DIRECTORY.workspaceId) ?? [];
    const priya = members.findIndex((member) => member.userId === 'user_priya');
    members.splice(priya, 1, {
      ...members[priya],
      status: 'removed',
      removedAt: '2026-11-02T00:00:00.000Z',
    } as (typeof members)[number]);
    await h.queries.refetchQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).workspaceRoster(DIRECTORY.workspaceId),
    });
    await vi.waitFor(() =>
      expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull(),
    );
    const reread = h.fake.hold('workspaces.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await reread.reached;

    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
    expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull();
  });

  test('a removal blocked by a refused access update to one of their brains says it needs a fix, not a retry', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', {
      status: 409,
      data: {
        reason: 'brain_access_blocked',
        brainId: 'brain-1',
        retryable: false,
      },
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't remove Priya Rao: access to one of their brains can't change until we fix a problem with it.",
    );
    expect(screen.getByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' })).toBe(dialog);
  });

  test('a removal whose answer is lost after it applied says only that the person was removed, even when they owned brains alone', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE]));

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', { answer: 'none', applied: true });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull(),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
    );
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toHaveLength(1);
    expect(h.fake.violations).toEqual([]);
  });

  test('a removal answered 503 under a code this build does not know, after it applied, says the person was removed', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE]));

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', {
      status: 503,
      code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
      uncheckedData: undefined,
      applied: true,
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toHaveLength(1);
  });

  test('retrying a removal that already applied says only that the person was removed', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE]));
    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', { answer: 'none', applied: true });
    h.fake.failNext('workspaces.members.get', { status: 403 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await within(dialog).findByRole('alert');
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toHaveLength(2);
  });

  test('a removal whose answer is lost stays uncertain when the person cannot be read back', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', { answer: 'none', applied: true });
    h.fake.failNext('workspaces.members.get', { status: 403 });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "It isn't clear whether Priya Rao was removed. Reload the page to check.",
    );
    expect(requestsFor(h.fake, 'workspaces.members.get')).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: 'Priya Rao removed' })).toBeNull();
  });

  test('a 404 for the workspace, not the person, keeps asking to try again', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', {
      status: 404,
      message: 'Workspace unavailable',
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't remove Priya Rao. Try again.",
    );
    expect(requestsFor(h.fake, 'workspaces.members.get')).toHaveLength(1);
    expect(screen.getByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' })).toBe(dialog);
    expect(
      screen.queryByRole('dialog', {
        name: 'Priya Rao is no longer in this workspace.',
      }),
    ).toBeNull();
  });

  test('a removal answered by a missing route keeps asking to try again without reading the person back', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', { status: 404, message: 'Route not found' });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't remove Priya Rao. Try again.",
    );
    expect(requestsFor(h.fake, 'workspaces.members.get')).toHaveLength(0);
    expect(screen.getByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' })).toBe(dialog);
  });

  test('removing someone the workspace has no record of says they are no longer in it and drops their row', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const members = h.fake.members.get(DIRECTORY.workspaceId) ?? [];
    members.splice(
      members.findIndex((member) => member.userId === 'user_priya'),
      1,
    );

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(
      await screen.findByRole('dialog', {
        name: 'Priya Rao is no longer in this workspace.',
      }),
    ).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(screen.queryByText('Priya Rao', { selector: 'span' })).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
    );
    expect(
      screen.queryByText(
        (_, element) => element?.textContent === "Couldn't remove Priya Rao. Try again.",
      ),
    ).toBeNull();
    expect(h.fake.violations).toEqual([]);
  });

  test('a removal refused for missing permission says so inside the confirmation', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', { status: 403 });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "You can't remove Priya Rao.",
    );
  });

  test('a cancel refused because the invitation was already accepted closes the confirmation, says so once, and the row leaves', async () => {
    const h = mountMembers();

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Cancel the invitation for lee@acme.test?',
    });
    const invitations = h.fake.invitations.get(ACME.workspaceId) ?? [];
    const lee = invitations.findIndex((invitation) => invitation.id === 'inv_from_owner');
    invitations.splice(lee, 1, {
      ...invitations[lee],
      status: 'accepted',
    } as (typeof invitations)[number]);

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }));

    expect(
      await screen.findAllByRole('dialog', {
        name: 'lee@acme.test already accepted or declined the invitation.',
      }),
    ).toHaveLength(1);
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(screen.queryByRole('row', { name: /lee@acme\.test/ })).toBeNull(),
    );
  });
});

function plantedRow(assignableRoles: ('owner' | 'admin' | 'member')[], canRemove: boolean) {
  const changeRoleReasons = assignableRoles.length > 0 ? [] : ['insufficient_role'];
  const removeReasons = canRemove ? [] : ['insufficient_role'];
  return {
    capabilities: {
      changeRole: {
        allowed: changeRoleReasons.length === 0,
        reasons: changeRoleReasons,
        assignableRoles,
      },
      remove: { allowed: removeReasons.length === 0, reasons: removeReasons },
    },
  };
}

type RowDecisions = NonNullable<
  NonNullable<SettingsApiWorkspaceSeed['members']>[number]['decisions']
>;

function teamMember(
  userId: string,
  name: string,
  role: 'owner' | 'admin' | 'member',
  decisions?: RowDecisions,
) {
  return {
    userId,
    name,
    email: `${userId.replace('user_', '')}@acme.test`,
    role,
    status: 'active' as const,
    removedAt: null,
    ...(decisions === undefined ? {} : { decisions }),
  };
}

const ROLES: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  members: [
    teamMember(SETTINGS_API_ACCOUNT.userId, SETTINGS_API_ACCOUNT.name, 'owner'),
    teamMember('user_olu', 'Olu Bello', 'owner'),
    teamMember('user_maya', 'Maya Chen', 'admin', plantedRow(['member'], false)),
    teamMember('user_priya', 'Priya Rao', 'member', plantedRow([], true)),
    teamMember('user_kim', 'Kim Park', 'member', plantedRow([], false)),
    teamMember('user_noor', 'Noor Diaz', 'member'),
  ],
};

function memberRow(name: string): HTMLElement {
  const cell = screen.getByText(name, { selector: 'span' });
  const row = cell.closest('tr');
  if (row === null) throw new Error(`${name} has no row`);
  return row;
}

function savedCheckShown(name: string): boolean {
  return memberRow(name).querySelector('[data-slot="settings-saved-check"][data-shown]') !== null;
}

async function openRoleMenu(h: ReturnType<typeof mountMembers>, name: string) {
  await h.user.click(
    await screen.findByRole('button', { name: (label) => label.endsWith(`, role for ${name}`) }),
  );
  return screen.findByRole('menu');
}

function roleUpdates(fake: SettingsApiFake): unknown[] {
  return requestsFor(fake, 'workspaces.members.update').map((request) => request.body);
}

const MANAGED_OWNER = teamMember(SETTINGS_API_ACCOUNT.userId, SETTINGS_API_ACCOUNT.name, 'owner');
const CHANGING_MEMBER = teamMember('user_priya', 'Priya Rao', 'member');
const UNCHANGED_MEMBER = teamMember('user_noor', 'Noor Diaz', 'member');
const MANAGED_PENDING_ROSTER: SettingsApiWorkspaceSeed = {
  ...ACME,
  invitations: [],
  members: [MANAGED_OWNER, CHANGING_MEMBER, UNCHANGED_MEMBER],
  membersChangeUnsettled: true,
};
const PENDING_MEMBER_EXPLANATION = /permission change is still being applied/i;
const PENDING_MEMBER_COPY = 'A permission change is still being applied. Try again in a moment.';

function enabledMemberActions(name: string): HTMLElement[] {
  return within(memberRow(name))
    .queryAllByRole('button', {
      name: (label) => label.endsWith(`, role for ${name}`) || label === `More actions for ${name}`,
    })
    .filter((button) => !button.matches(':disabled, [aria-disabled="true"]'));
}

function expectMemberActions(name: string, role: string) {
  const actions = enabledMemberActions(name);
  expect(actions).toHaveLength(2);
  const row = within(memberRow(name));
  expect(row.getByRole('button', { name: `${role}, role for ${name}` })).toBeVisible();
  expect(row.getByRole('button', { name: `More actions for ${name}` })).toBeVisible();
}

function expectOnlyOwnerSelfMenu() {
  const { name } = MANAGED_OWNER;
  const row = within(memberRow(name));
  const menu = row.getByRole('button', { name: `More actions for ${name}` });
  expect(row.getByText('Owner', { exact: true })).toBeVisible();
  expect(menu).toBeVisible();
  expect(enabledMemberActions(name)).toEqual([menu]);
}

async function expectReadablePendingRoster() {
  return vi.waitFor(() => {
    const section = within(screen.getByRole('region', { name: 'People in this workspace' }));
    expect(section.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(shownRows()).toHaveLength(3);
    expectOnlyOwnerSelfMenu();
    for (const { name } of [CHANGING_MEMBER, UNCHANGED_MEMBER]) {
      expect(within(memberRow(name)).getByText('Member', { exact: true })).toBeVisible();
      expect(enabledMemberActions(name), name).toEqual([]);
    }
    return section;
  });
}

describe('WorkspaceMembersSection: temporary member actions', () => {
  test('explains why role changes and removal are temporarily unavailable in the readable roster', async () => {
    mountMembers(MANAGED_PENDING_ROSTER);
    const roster = await expectReadablePendingRoster();

    await vi.waitFor(() => {
      const [explanation] = roster.queryAllByText(PENDING_MEMBER_EXPLANATION);
      expect(
        explanation,
        'the readable roster explains the temporary action restriction',
      ).toBeDefined();
      expect(explanation).toBeVisible();
    });
  });

  test('a roster already on screen announces a permission change that a refresh finds pending from a status region that stayed empty for a frame first', async () => {
    const settled = [MANAGED_OWNER, CHANGING_MEMBER, UNCHANGED_MEMBER];
    const h = mountMembers({ ...ACME, invitations: [], members: settled });
    const roster = within(await screen.findByRole('region', { name: 'People in this workspace' }));
    await vi.waitFor(() => {
      expect(roster.getByRole('table', { name: 'Members' })).toBeVisible();
      expect(shownRows()).toHaveLength(3);
    });
    expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
    const events = recordLiveRegions();
    h.fake.setMembersChangeUnsettled(ACME.workspaceId, true);

    await h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.userId).workspaceRoster(ACME.workspaceId),
    });

    const notice = await vi.waitFor(() => {
      const [shown, ...others] = roster
        .getAllByRole('status')
        .filter((status) => status.textContent === PENDING_MEMBER_COPY);
      expect(others).toEqual([]);
      if (shown === undefined) throw new Error('no status region holds the pending copy');
      return shown;
    });
    expect(roster.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(arrivalOf(events(), notice, PENDING_MEMBER_COPY)).toBe(AFTER_EMPTY_FRAME);
  });

  test('restores the applicable row controls when the roster answers after settlement', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => vi.useRealTimers());
    const h = mountMembers(MANAGED_PENDING_ROSTER);
    await expectReadablePendingRoster();
    h.fake.setMembersChangeUnsettled(ACME.workspaceId, false);
    h.fake.members.set(ACME.workspaceId, [
      MANAGED_OWNER,
      { ...CHANGING_MEMBER, role: 'admin' },
      UNCHANGED_MEMBER,
    ]);

    await vi.waitFor(async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(
        screen.getByRole('button', { name: `Admin, role for ${CHANGING_MEMBER.name}` }),
      ).toBeVisible();
    });
    expect(shownRows()).toHaveLength(3);
    expectMemberActions(CHANGING_MEMBER.name, 'Admin');
    expectMemberActions(UNCHANGED_MEMBER.name, 'Member');
    expectOnlyOwnerSelfMenu();
    expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
  });

  test('a former member who rejoins while their return is applied shows as a member once it settles', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => vi.useRealTimers());
    const departed = {
      ...CHANGING_MEMBER,
      status: 'removed' as const,
      removedAt: '2026-11-02T00:00:00.000Z',
    };
    const h = mountMembers({
      ...MANAGED_PENDING_ROSTER,
      members: [MANAGED_OWNER, departed, UNCHANGED_MEMBER],
    });
    await vi.waitFor(() =>
      expect(within(memberRow(CHANGING_MEMBER.name)).queryByText('Deactivated')).not.toBeNull(),
    );
    h.fake.members.set(ACME.workspaceId, [MANAGED_OWNER, CHANGING_MEMBER, UNCHANGED_MEMBER]);
    h.fake.setMembersChangeUnsettled(ACME.workspaceId, false);

    await vi.waitFor(async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(
        screen.getByRole('button', { name: `Member, role for ${CHANGING_MEMBER.name}` }),
      ).toBeVisible();
    });
    expect(within(memberRow(CHANGING_MEMBER.name)).queryByText('Deactivated')).toBeNull();
    expect(shownRows()).toHaveLength(3);
  });

  test('keeps an Admin view of the Owner row read-only without a temporary explanation', async () => {
    mountMembers({
      ...ACME,
      role: 'admin',
      invitations: [],
      members: [
        teamMember(SETTINGS_API_ACCOUNT.userId, SETTINGS_API_ACCOUNT.name, 'admin'),
        teamMember('user_olu', 'Olu Bello', 'owner'),
        UNCHANGED_MEMBER,
      ],
    });

    expect(await screen.findByRole('table', { name: 'Members' })).toBeVisible();
    expect(within(memberRow('Olu Bello')).getByText('Owner', { exact: true })).toBeVisible();
    expect(enabledMemberActions('Olu Bello')).toEqual([]);
    expectMemberActions(UNCHANGED_MEMBER.name, 'Member');
    expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
  });
});

const WINE = { brainId: 'brain_wine', name: 'Wine' };
const LAUNCH = { brainId: 'brain_launch', name: 'Launch plan' };

function withPriyaOwningAlone(
  workspace: SettingsApiWorkspaceSeed,
  brains: readonly { brainId: string; name: string }[],
): SettingsApiWorkspaceSeed {
  return {
    ...workspace,
    members: (workspace.members ?? []).map((person) =>
      person.userId === 'user_priya' ? { ...person, ownsAlone: brains } : person,
    ),
  };
}

const MOVES_TO_YOU = 'Any brains Priya Rao owns alone will move to you.';

describe('WorkspaceMembersSection: removing the only Owner of brains', () => {
  test('a workspace Owner is warned in general terms, removes the person without naming a brain and is told which brains they now own', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE, LAUNCH]));

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription(
      `They'll lose access to Acme and its brains. ${MOVES_TO_YOU}`,
    );
    expect(within(dialog).queryByRole('list')).toBeNull();
    expect(within(dialog).queryByText('Wine')).toBeNull();

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(
      await screen.findByRole('dialog', {
        name: "Priya Rao removed. You're now an Owner of Launch plan and Wine.",
      }),
    ).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.members.remove').map((request) => request.body)).toEqual(
      [undefined],
    );
  });

  test('an Owner who also holds the Admin role, whose workspace role arrives as admin,owner, is warned the same way', async () => {
    const h = mountMembers(
      withPriyaOwningAlone({ ...DIRECTORY, role: 'admin,owner' }, [WINE, LAUNCH]),
    );

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription(
      `They'll lose access to Acme and its brains. ${MOVES_TO_YOU}`,
    );
  });

  test('a workspace Owner sees the same warning for someone who owns no brain alone and is told only that they were removed', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining(MOVES_TO_YOU));

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
  });

  test('a workspace Admin is promised no brains and, when the person owns brains alone, is told how many and can only close the dialog', async () => {
    const h = mountMembers(withPriyaOwningAlone({ ...DIRECTORY, role: 'admin' }, [WINE, LAUNCH]));

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription("They'll lose access to Acme and its brains.");

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    const refused = await screen.findByRole('alertdialog', { name: "You can't remove Priya Rao" });
    expect(refused).toHaveAccessibleDescription(
      "They're the only Owner of 2 brains. Ask a workspace Owner to remove Priya Rao.",
    );
    expect(within(refused).queryByText('Wine')).toBeNull();
    expect(
      within(refused)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Got it']);
    await vi.waitFor(() => expect(refused.contains(document.activeElement)).toBe(true));
    expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).toBeNull();

    await h.user.click(within(refused).getByRole('button', { name: 'Got it' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toHaveLength(1);
  });

  test('someone the refusal shows is no longer a workspace Owner is not promised the brains when they open Remove again', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE]));
    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining(MOVES_TO_YOU));
    h.fake.workspaces = h.fake.workspaces.map((workspace) =>
      workspace.id === DIRECTORY.workspaceId ? { ...workspace, role: 'admin' } : workspace,
    );

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    const refused = await screen.findByRole('alertdialog', { name: "You can't remove Priya Rao" });
    await h.user.click(within(refused).getByRole('button', { name: 'Got it' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(
        h.fake.requests.filter((request) => request.operation === 'workspaces.list').length,
      ).toBeGreaterThan(1),
    );

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const reopened = await screen.findByRole('alertdialog', {
      name: 'Remove Priya Rao from Acme?',
    });
    await vi.waitFor(() =>
      expect(reopened).toHaveAccessibleDescription("They'll lose access to Acme and its brains."),
    );
  });
});

describe('WorkspaceMembersSection: role menus', () => {
  test('each row offers exactly the roles the server lists for it, and no menu when it lists nothing', async () => {
    const h = mountMembers(ROLES);

    const maya = await openRoleMenu(h, 'Maya Chen');
    const mayaRoles = within(maya).getAllByRole('menuitemradio');
    expect(mayaRoles.map((item) => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
      ['Admin', 'true'],
      ['Member', 'false'],
    ]);
    expect(within(maya).queryByRole('menuitem', { name: 'Remove from workspace' })).toBeNull();
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    expect(
      within(memberRow('Priya Rao')).queryByRole('button', { name: /, role for / }),
    ).toBeNull();
    const actions = screen.getByRole('button', { name: 'More actions for Priya Rao' });
    await h.user.click(actions);
    const priya = await screen.findByRole('menu');
    expect(within(priya).queryAllByRole('menuitemradio')).toEqual([]);
    await h.user.click(within(priya).getByRole('menuitem', { name: 'Remove from workspace' }));
    const confirmation = await screen.findByRole('alertdialog');
    await h.user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(document.activeElement).toBe(actions));

    expect(screen.getByText('kim@acme.test')).toBeTruthy();
    expect(within(memberRow('Kim Park')).queryByRole('button')).toBeNull();
  });

  test('any other role change saves at once, shows the check beside the role and one toast naming the change', async () => {
    const h = mountMembers(ROLES);

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    await vi.waitFor(() => expect(roleUpdates(h.fake)).toEqual([{ role: 'admin' }]));
    await vi.waitFor(() => expect(savedCheckShown('Noor Diaz')).toBe(true));
    expect(within(memberRow('Noor Diaz')).getByText('Admin')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Noor Diaz is now an Admin' })).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test.each([
    {
      name: 'Make someone an Owner',
      person: 'Noor Diaz',
      choose: 'Owner',
      title: 'Make Noor Diaz an Owner?',
      description:
        'As an Owner, Noor Diaz can manage billing, delete Acme, and change or remove any Owner, including you.',
      action: 'Make Owner',
      sent: { role: 'owner' },
      done: 'Noor Diaz is now an Owner',
      shown: 'Owner',
    },
    {
      name: 'Change your own role',
      person: SETTINGS_API_ACCOUNT.name,
      choose: 'Admin',
      title: 'Change your role to Admin?',
      description: 'Only an Owner can make you an Owner again.',
      action: 'Change role',
      sent: { role: 'admin' },
      done: "You're now an Admin",
      shown: 'Admin',
    },
  ])(
    '$name asks first, sends nothing on Cancel, then saves on confirming with the check and a toast',
    async (row) => {
      const h = mountMembers(ROLES);

      await openRoleMenu(h, row.person);
      await h.user.click(screen.getByRole('menuitemradio', { name: row.choose }));
      let dialog = await screen.findByRole('alertdialog', { name: row.title });
      expect(dialog).toHaveAccessibleDescription(row.description);
      await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await vi.waitFor(() =>
        expect(
          screen.getByRole('button', {
            name: (label) => label.endsWith(`, role for ${row.person}`),
          }),
        ).toHaveFocus(),
      );
      expect(roleUpdates(h.fake)).toEqual([]);

      await openRoleMenu(h, row.person);
      await h.user.click(screen.getByRole('menuitemradio', { name: row.choose }));
      dialog = await screen.findByRole('alertdialog', { name: row.title });
      await h.user.click(within(dialog).getByRole('button', { name: row.action }));

      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(await screen.findByRole('dialog', { name: row.done })).toBeTruthy();
      expect(roleUpdates(h.fake)).toEqual([row.sent]);
      await vi.waitFor(() => expect(savedCheckShown(row.person)).toBe(true));
      expect(within(memberRow(row.person)).getByText(row.shown)).toBeTruthy();
      expect(h.fake.violations).toEqual([]);
    },
  );

  test('a refused role change shows Not saved under the role while the roster reads again', async () => {
    const h = mountMembers(ROLES);
    await screen.findByText('noor@acme.test');
    const rosterReads = () => requestsFor(h.fake, 'workspaces.members.list').length;
    const before = rosterReads();
    h.fake.failNext('workspaces.members.update', {
      status: 409,
      data: { reason: 'last_owner', retryable: false, reasons: ['last_owner'] },
    });

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));

    await vi.waitFor(() =>
      expect(within(memberRow('Noor Diaz')).getByText('Not saved')).toBeTruthy(),
    );
    await vi.waitFor(() => expect(rosterReads()).toBeGreaterThan(before));
    expect(within(memberRow('Noor Diaz')).getByText('Member')).toBeTruthy();
    expect(savedCheckShown('Noor Diaz')).toBe(false);
  });

  test('a role change still being saved shows its role menu busy', async () => {
    const h = mountMembers(ROLES);
    const saving = h.fake.hold('workspaces.members.update');
    onTestFinished(saving.release);

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));
    await saving.reached;

    const menu = screen.getByRole('button', {
      name: (label) => label.endsWith(', role for Noor Diaz'),
    });
    expect(menu.getAttribute('aria-busy')).toBe('true');
    saving.release();
    await vi.waitFor(() => expect(menu.getAttribute('aria-busy')).toBeNull());
    expect(await screen.findByRole('heading', { name: 'Noor Diaz is now an Admin' })).toBeTruthy();
  });

  test('a change refused because the workspace would have no Owner says so, not only Not saved', async () => {
    const h = mountMembers({
      ...ROLES,
      members: [
        teamMember(
          SETTINGS_API_ACCOUNT.userId,
          SETTINGS_API_ACCOUNT.name,
          'owner',
          plantedRow(['admin', 'member'], false),
        ),
        teamMember('user_noor', 'Noor Diaz', 'member'),
      ],
    });

    await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Admin?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'error',
        title: 'Not saved',
        description: 'Make someone else an Owner first.',
      }),
    );
    expect(roleUpdates(h.fake)).toEqual([{ role: 'admin' }]);
    expect(within(memberRow(SETTINGS_API_ACCOUNT.name)).getByText('Not saved')).toBeTruthy();
  });

  test('a change refused because the person was removed meanwhile names them, from the reason', async () => {
    const h = mountMembers(ROLES);
    await screen.findByText('noor@acme.test');
    h.fake.failNext('workspaces.members.update', {
      status: 409,
      data: { reason: 'member_removed', retryable: false, reasons: ['member_removed'] },
    });

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'error',
        title: 'Not saved',
        description: 'Noor Diaz is no longer in this workspace.',
      }),
    );
    expect(roleUpdates(h.fake)).toEqual([{ role: 'admin' }]);
  });

  test.each([
    { held: 'admin,member', choose: 'Admin', shown: 'Admin' },
    { held: 'admin,owner', choose: 'Owner', shown: 'Owner' },
  ])(
    'someone holding $held shows as $shown and can be set to just $choose',
    async ({ held, choose, shown }) => {
      const h = mountMembers({
        ...ROLES,
        members: [
          teamMember(SETTINGS_API_ACCOUNT.userId, SETTINGS_API_ACCOUNT.name, 'owner'),
          teamMember('user_olu', 'Olu Bello', 'owner'),
          { ...teamMember('user_lee', 'Lee Wong', 'member'), role: held },
        ],
      });

      const menu = await openRoleMenu(h, 'Lee Wong');
      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .filter((item) => item.getAttribute('aria-checked') === 'true'),
      ).toEqual([]);
      await h.user.click(within(menu).getByRole('menuitemradio', { name: choose }));

      expect(screen.queryByRole('alertdialog')).toBeNull();
      await vi.waitFor(() => expect(roleUpdates(h.fake)).toEqual([{ role: choose.toLowerCase() }]));
      await vi.waitFor(() => expect(savedCheckShown('Lee Wong')).toBe(true));
      expect(
        h.fake.members.get(ROLES.workspaceId)?.find((m) => m.userId === 'user_lee')?.role,
      ).toBe(choose.toLowerCase());
      expect(within(memberRow('Lee Wong')).getByText(shown)).toBeTruthy();
      expect(h.fake.violations).toEqual([]);
    },
  );

  test.each([
    {
      name: "Take away another person's Owner role",
      person: 'Olu Bello',
      choose: 'Admin',
      title: 'Make Olu Bello an Admin?',
      description:
        'Olu Bello will no longer be an Owner. Only an Owner can make them an Owner again.',
      action: 'Make Admin',
      sent: { role: 'admin' },
    },
    {
      name: 'Make another Owner a Member',
      person: 'Olu Bello',
      choose: 'Member',
      title: 'Make Olu Bello a Member?',
      description:
        "Olu Bello will no longer be an Owner or manage members and workspace settings. Invitations they sent that a member couldn't send are canceled. Only an Owner can make them an Owner again.",
      action: 'Make Member',
      sent: { role: 'member' },
    },
    {
      name: 'Make an Admin a Member',
      person: 'Maya Chen',
      choose: 'Member',
      title: 'Make Maya Chen a Member?',
      description:
        "Maya Chen will stop managing members and workspace settings. Invitations they sent that a member couldn't send are canceled.",
      action: 'Make Member',
      sent: { role: 'member' },
    },
  ])('$name asks first and sends nothing until confirmed', async (row) => {
    const h = mountMembers(ROLES);

    await openRoleMenu(h, row.person);
    await h.user.click(screen.getByRole('menuitemradio', { name: row.choose }));
    let dialog = await screen.findByRole('alertdialog', { name: row.title });
    expect(dialog).toHaveAccessibleDescription(row.description);
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(roleUpdates(h.fake)).toEqual([]);

    await openRoleMenu(h, row.person);
    await h.user.click(screen.getByRole('menuitemradio', { name: row.choose }));
    dialog = await screen.findByRole('alertdialog', { name: row.title });
    await h.user.click(within(dialog).getByRole('button', { name: row.action }));

    await vi.waitFor(() => expect(roleUpdates(h.fake)).toEqual([row.sent]));
    await vi.waitFor(() => expect(savedCheckShown(row.person)).toBe(true));
    expect(within(memberRow(row.person)).getByText(row.choose)).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test('making yourself a Member keeps you on Members, now as a list you can only read', async () => {
    const { harness: h, router } = mountMembersPage(ROLES);
    const directory = await h.queries.fetchQuery(
      workspaceActiveMembersReadOptions(async () => h.host, {
        accountId: SETTINGS_API_ACCOUNT.userId,
        workspaceId: ROLES.workspaceId,
      }),
    );
    expect(
      directory.items.find(({ user }) => user.userId === SETTINGS_API_ACCOUNT.userId)?.role,
    ).toBe('owner');

    await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Member' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Member?' });
    expect(
      within(dialog).getByText(
        "Only an Owner can make you an Owner again. You'll also stop managing members and workspace settings. Invitations you sent that a member couldn't send are canceled.",
      ),
    ).toBeTruthy();
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));

    await vi.waitFor(() => {
      expect(screen.queryByRole('button', { name: /, role for / })).toBeNull();
      expect(within(memberRow(SETTINGS_API_ACCOUNT.name)).getByText('Member')).toBeTruthy();
    });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
    expect(roleUpdates(h.fake)).toEqual([{ role: 'member' }]);
  });
});

test.each([
  { role: 'owner', kind: 'team', offered: true },
  { role: 'admin', kind: 'team', offered: true },
  { role: 'owner', kind: 'personal', offered: false },
] as const)(
  'a $kind workspace $role sees Company access exactly when offersCompanyAccess says so',
  async ({ role, kind, offered }) => {
    const h = mountMembers({ ...ACME, role, kind });
    const listed = workspaceListReadOptions(h.host, {
      accountId: SETTINGS_API_ACCOUNT.userId,
    }).queryKey;
    await vi.waitFor(() => expect(h.queries.getQueryData(listed)).toBeDefined());
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    await screen.findByRole('cell', { name: /Sam/ });

    const entry = h.queries
      .getQueryData(listed)
      ?.items.find((item) => item.id === ACME.workspaceId);
    if (entry === undefined) throw new Error('Acme is not in the workspace list.');
    expect(offersCompanyAccess(entry)).toBe(offered);
    expect(screen.queryByRole('heading', { name: 'Company access' }) !== null).toBe(offered);
  },
);
