import {
  CLOUD_REPORT_OPEN_EVENT,
  CLOUD_REPORT_SIDEBAR_ATTRIBUTE,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { setShellSidebarSavedOpen } from './shell-sidebar-preference';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  __resetLocalMenuActionBusForTests();
});

function reportButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Report a bug' });
}

function sidebarFooterItemOf(element: HTMLElement): HTMLElement {
  const item = element.closest<HTMLElement>('[data-slot="sidebar-menu-item"]');
  expect(item?.closest('[data-slot="shell-sidebar"] [data-slot="sidebar-footer"]')).not.toBeNull();
  return item ?? expect.unreachable('the button sits in a sidebar menu item');
}

function sidebarOffersReport(): boolean {
  return document.documentElement.hasAttribute(CLOUD_REPORT_SIDEBAR_ATTRIBUTE);
}

function onTheCloudWeb(): void {
  onTestFinished(enterCloudWebPage());
  onTestFinished(cleanupCloudWeb);
}

function watchOfferReads(): boolean[] {
  const offerReads: boolean[] = [];
  const offer = new MutationObserver(() => offerReads.push(sidebarOffersReport()));
  offer.observe(document.documentElement, { attributeFilter: [CLOUD_REPORT_SIDEBAR_ATTRIBUTE] });
  onTestFinished(() => offer.disconnect());
  return offerReads;
}

const ACME_MEMBER = {
  workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'member' as const }],
  projects: [],
};

test("a signed-out main window shows Report a bug in the sidebar's footer, and a click opens the report", async () => {
  serveBrainToThePage();
  const window = await openDesktopWindow({ windowKind: 'main', prepare: signedOutThisComputer });
  await window.shownAt('/this-device/');

  const button = await screen.findByRole('button', { name: 'Report a bug' });
  sidebarFooterItemOf(button);

  await userEvent.click(button);

  await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
});

test('a signed-in main window shows Report a bug directly above the account menu, and a click opens the report', async () => {
  serveBrainToThePage();
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const)
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
    },
  });
  await window.shownAt('/this-device/');

  const account = await screen.findByRole('button', { name: /^Account menu for / });
  const button = await screen.findByRole('button', { name: 'Report a bug' });
  expect(sidebarFooterItemOf(button).nextElementSibling).toBe(sidebarFooterItemOf(account));

  await userEvent.click(button);

  await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
});

test("a Cloud web page shows Report a bug directly above the account menu, tells the Cloud's reporter to hide its floating button, and a click opens the reporter", async () => {
  onTheCloudWeb();
  announceCloudReporter();
  onTestFinished(forgetCloudReporter);
  const opened = vi.fn();
  window.addEventListener(CLOUD_REPORT_OPEN_EVENT, opened);
  onTestFinished(() => window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, opened));
  const { shownAt } = renderCloudWebAt('/acme', ACME_MEMBER);
  await shownAt('/acme');

  const account = await screen.findByRole('button', { name: /^Account menu for / });
  const button = await screen.findByRole('button', { name: 'Report a bug' });
  expect(sidebarFooterItemOf(button).nextElementSibling).toBe(sidebarFooterItemOf(account));
  expect(sidebarOffersReport()).toBe(true);

  await userEvent.click(button);

  await expect.poll(() => opened.mock.calls.length).toBe(1);
  cleanup();
  expect(sidebarOffersReport()).toBe(false);
});

test("while a Cloud web page is still loading the account, the sidebar's footer already shows Report a bug where it stays once loaded, and the sidebar keeps offering it to the reporter through the load", async () => {
  onTheCloudWeb();
  announceCloudReporter();
  onTestFinished(forgetCloudReporter);
  const offerReads = watchOfferReads();
  let account: { release(): void } | undefined;
  const { shownAt } = renderCloudWebAt('/acme', ACME_MEMBER, undefined, (fake) => {
    account = fake.hold('me.get');
  });
  await shownAt('/acme');

  const loadingReport = await screen.findByRole('button', { name: 'Report a bug' });
  sidebarFooterItemOf(loadingReport);
  expect(screen.queryByRole('button', { name: /^Account menu for / })).toBeNull();
  expect(sidebarOffersReport()).toBe(true);
  const loadingTop = loadingReport.getBoundingClientRect().top;

  account?.release();
  const accountMenu = await screen.findByRole('button', { name: /^Account menu for / });
  const loadedReport = screen.getByRole('button', { name: 'Report a bug' });
  expect(sidebarFooterItemOf(loadedReport).nextElementSibling).toBe(
    sidebarFooterItemOf(accountMenu),
  );
  expect(loadedReport.getBoundingClientRect().top).toBeCloseTo(loadingTop, 0);
  expect(sidebarOffersReport()).toBe(true);
  expect(offerReads).not.toContain(false);
});

test("arriving at the bare address, the outline shown while the app decides where to go already has Report a bug in its sidebar's footer, and the sidebar keeps offering it to the reporter into the workspace", async () => {
  onTheCloudWeb();
  announceCloudReporter();
  onTestFinished(forgetCloudReporter);
  const offerReads = watchOfferReads();
  let workspaces: { reached: Promise<unknown>; release(): void } | undefined;
  const { shownAt } = renderCloudWebAt('/', ACME_MEMBER, undefined, (fake) => {
    workspaces = fake.hold('workspaces.list');
  });
  await workspaces?.reached;

  const outlineReport = await screen.findByRole('button', { name: 'Report a bug' });
  expect(outlineReport.closest('[data-slot="shell-frame-outline"]')).not.toBeNull();
  sidebarFooterItemOf(outlineReport);
  expect(sidebarOffersReport()).toBe(true);

  workspaces?.release();
  await shownAt('/acme');
  const accountMenu = await screen.findByRole('button', { name: /^Account menu for / });
  const workspaceReport = screen.getByRole('button', { name: 'Report a bug' });
  expect(sidebarFooterItemOf(workspaceReport).nextElementSibling).toBe(
    sidebarFooterItemOf(accountMenu),
  );
  expect(sidebarOffersReport()).toBe(true);
  expect(offerReads).not.toContain(false);
});

test("arriving at the bare address on a narrow screen, where the outline has no way to open its sidebar, the outline leaves Report a bug to the reporter's floating button", async () => {
  await page.viewport(700, 800);
  onTheCloudWeb();
  announceCloudReporter();
  onTestFinished(forgetCloudReporter);
  let workspaces: { reached: Promise<unknown>; release(): void } | undefined;
  const { shownAt } = renderCloudWebAt('/', ACME_MEMBER, undefined, (fake) => {
    workspaces = fake.hold('workspaces.list');
  });
  await workspaces?.reached;
  await waitFor(() =>
    expect(document.querySelector('[data-slot="shell-frame-outline"]')).not.toBeNull(),
  );

  const footerReportRows = [
    ...document.querySelectorAll('[data-slot="shell-sidebar"] [data-slot="sidebar-footer"] button'),
  ].filter((button) => button.textContent?.includes('Report a bug') === true);
  expect(footerReportRows).toEqual([]);
  expect(sidebarOffersReport()).toBe(false);

  workspaces?.release();
  await shownAt('/acme');
});

test('on a narrow Cloud web page, Report a bug in the sidebar drawer closes the drawer before the reporter opens', async () => {
  await page.viewport(700, 800);
  onTheCloudWeb();
  announceCloudReporter();
  onTestFinished(forgetCloudReporter);
  const drawerOpenAtRequest: boolean[] = [];
  const drawerOpen = () =>
    document.querySelector('[data-slot="shell-sidebar-drawer"]')?.hasAttribute('data-open') ===
    true;
  const opened = () => drawerOpenAtRequest.push(drawerOpen());
  window.addEventListener(CLOUD_REPORT_OPEN_EVENT, opened);
  onTestFinished(() => window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, opened));
  const { shownAt } = renderCloudWebAt('/acme', ACME_MEMBER);
  await shownAt('/acme');
  await userEvent.click(await screen.findByRole('button', { name: 'Workspace sidebar' }));
  await expect.poll(drawerOpen).toBe(true);

  await userEvent.click(await screen.findByRole('button', { name: 'Report a bug' }));

  await expect.poll(() => drawerOpenAtRequest).toEqual([false]);
});

test("a Cloud web page whose reporter is not ready shows no Report a bug item and leaves the reporter's floating button alone", async () => {
  onTheCloudWeb();
  const { shownAt } = renderCloudWebAt('/acme', ACME_MEMBER);
  await shownAt('/acme');
  await screen.findByRole('button', { name: /^Account menu for / });

  expect(reportButton()).toBeNull();
  expect(sidebarOffersReport()).toBe(false);
});

function centreX(element: Element): number {
  const box = element.getBoundingClientRect();
  return box.left + box.width / 2;
}

function iconOf(button: HTMLElement): Element {
  return button.querySelector('svg') ?? expect.unreachable('the row has an icon');
}

function textLeft(button: HTMLElement, text: string): number {
  const label = [...button.querySelectorAll('span')].find(
    (span) => span.children.length === 0 && span.textContent === text,
  );
  return (label ?? expect.unreachable(`the row shows ${text}`)).getBoundingClientRect().left;
}

test.each([
  { role: 'owner', card: 'a link to billing' },
  { role: 'member', card: 'plain text' },
] as const)(
  'in a workspace on a trial, as $role (plan card as $card), the footer lists Report a bug, then the plan card, then the account, sharing one icon centre line and one label edge in the open sidebar and the collapsed rail',
  async ({ role }) => {
    onTheCloudWeb();
    announceCloudReporter();
    onTestFinished(forgetCloudReporter);
    const { shownAt } = renderCloudWebAt('/acme', {
      workspaces: [
        {
          workspaceId: 'ws_acme',
          name: 'Acme',
          alias: 'acme',
          role,
          kind: 'team',
          plan: {
            id: PLAN_IDS.teamsPro,
            name: 'Teams Pro',
            trial: {
              status: 'active',
              endsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            },
          },
          billing: null,
        },
      ],
      brains: [],
    });
    await shownAt('/acme');
    const account = await screen.findByRole('button', { name: /^Account menu for / });
    const report = await screen.findByRole('button', { name: 'Report a bug' });
    const plan = await screen.findByTestId('shell-plan-card');
    const avatar =
      account.querySelector('[data-slot="avatar"]') ??
      expect.unreachable('the account row shows an avatar');
    const name = account.getAttribute('aria-label')?.replace('Account menu for ', '') ?? '';

    expect(sidebarFooterItemOf(report).nextElementSibling).toBe(sidebarFooterItemOf(plan));
    expect(sidebarFooterItemOf(plan).nextElementSibling).toBe(sidebarFooterItemOf(account));

    const expectOneLine = () => {
      expect(centreX(iconOf(plan))).toBeCloseTo(centreX(avatar), 0);
      expect(centreX(iconOf(report))).toBeCloseTo(centreX(avatar), 0);
    };
    expectOneLine();
    expect(textLeft(plan, 'Teams Pro trial')).toBeCloseTo(textLeft(account, name), 0);
    expect(textLeft(report, 'Report a bug')).toBeCloseTo(textLeft(account, name), 0);

    onTestFinished(() => setShellSidebarSavedOpen(true));
    await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));
    await expect.poll(() => document.querySelector('[data-collapsible="icon"]')).not.toBeNull();
    await expect.poll(() => account.getBoundingClientRect().width).toBeLessThan(48);
    const transitions = (account.closest('[data-slot="shell-sidebar"]') ?? document.body)
      .getAnimations({ subtree: true })
      .filter((animation) => animation instanceof CSSTransition);
    await Promise.allSettled(transitions.map((transition) => transition.finished));

    expectOneLine();
  },
);

test.each([
  { state: 'expanded', open: true },
  { state: 'collapsed', open: false },
])('the workspace switcher avatar aligns with Home in the $state sidebar', async ({ open }) => {
  onTestFinished(cleanupCloudWeb);
  onTestFinished(() => setShellSidebarSavedOpen(true));
  setShellSidebarSavedOpen(open);
  renderCloudWebAt('/acme', ACME_MEMBER);

  const sidebar = within(await screen.findByRole('navigation', { name: 'Workspace' }));
  const switcher = await sidebar.findByRole('button', {
    name: 'Workspace: Acme. Switch workspace',
  });
  const homeIcon = iconOf(await sidebar.findByRole('link', { name: 'Home' }));
  const avatar =
    switcher.querySelector('[data-slot="avatar"]') ??
    expect.unreachable('the workspace switcher displays an avatar');

  expect(
    screen.getByRole('button', { name: 'Workspace sidebar' }).getAttribute('aria-expanded'),
  ).toBe(String(open));
  expect(avatar.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(homeIcon.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(centreX(avatar)).toBeCloseTo(centreX(homeIcon), 0);
});
