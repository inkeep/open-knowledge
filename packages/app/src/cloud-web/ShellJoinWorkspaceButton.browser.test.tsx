import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

vi.mock('@/App', () => ({ BrainProviders: () => <output>Brain content</output> }));

import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { getBrowserBrainAccess } from '@/lib/brain-capabilities';
import type { SettingsApiFake, SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { holdBrainSignIns } from './switcher-search.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const REVIEW_CREW = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };

const SHARED_FROM_REVIEW_CREW = {
  id: '00000000-0000-4000-8000-000000000021',
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
  title: 'pricing-faq',
  sharedBy: {
    userId: 'user-sharer',
    name: 'lead@review.test',
    image: null,
    email: 'sharer@example.test',
  },
  grantVersion: 'grant_1',
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspace: REVIEW_CREW,
  url: 'https://example.com/review-crew/handbook/~/guides/pricing-faq.md',
};

const REVIEW_CREW_BY_COMPANY = {
  id: REVIEW_CREW.workspaceId,
  name: REVIEW_CREW.name,
  alias: REVIEW_CREW.alias,
  domain: 'example.com',
};

const OTHER = { workspaceId: 'ws_other', alias: 'other', name: 'Other' };

const SHARED_FROM_OTHER = {
  ...SHARED_FROM_REVIEW_CREW,
  id: '00000000-0000-4000-8000-000000000022',
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c71',
  workspace: OTHER,
  url: 'https://example.com/other/handbook/~/guides/pricing-faq.md',
};

const OTHER_BY_COMPANY = {
  ...REVIEW_CREW_BY_COMPANY,
  id: OTHER.workspaceId,
  name: OTHER.name,
  alias: OTHER.alias,
};

const INVITATION_TO_REVIEW_CREW = {
  kind: 'workspace' as const,
  id: 'inv-ws_review',
  workspaceId: REVIEW_CREW.workspaceId,
  workspaceAlias: REVIEW_CREW.alias,
  workspaceName: REVIEW_CREW.name,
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

function guestOfReviewCrew(options: SettingsApiOptions) {
  const shell = renderCloudWebAt('/review-crew', {
    workspaces: [ACME],
    brains: [],
    sharedFilePages: [[SHARED_FROM_REVIEW_CREW]],
    ...options,
  });
  renderWithI18n(<BaseToaster />);
  return shell;
}

function topBar() {
  return within(screen.getByRole('banner', { name: 'Application' }));
}

async function joinButton() {
  return await waitFor(() => topBar().getByRole('button', { name: 'Join workspace' }));
}

async function guestHomeShown() {
  await screen.findByRole('button', {
    name: /^Workspace: Review Crew, as a guest\. .*Switch workspace$/,
  });
}

test('a guest whose workspace is not open to them sees no Join workspace button', async () => {
  const { shownAt } = guestOfReviewCrew({});
  await shownAt('/review-crew');
  await guestHomeShown();

  expect(topBar().queryByRole('button', { name: 'Join workspace' })).toBeNull();
});

test('a member sees no Join workspace button, even with other workspaces open to join', async () => {
  const { shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    companyWorkspaces: [REVIEW_CREW_BY_COMPANY],
  });
  await shownAt('/acme');
  await screen.findByRole('button', {
    name: 'Workspace: Acme. Workspaces are available to join. Switch workspace',
  });

  expect(topBar().queryByRole('button', { name: 'Join workspace' })).toBeNull();
});

test.each([
  { how: 'by company domain', open: { companyWorkspaces: [REVIEW_CREW_BY_COMPANY] } },
  { how: 'by invitation', open: { invitationsForYou: [INVITATION_TO_REVIEW_CREW] } },
])(
  'a guest with a workspace of their own joins one open to them $how in place, and the page becomes theirs',
  async ({ open }) => {
    const { shownAt, router } = guestOfReviewCrew(open);
    await shownAt('/review-crew');

    await userEvent.click(await joinButton());

    await screen.findByText((_, element) => element?.textContent === 'You joined Review Crew.', {
      selector: '[data-slot="notice-title"]',
    });
    await screen.findByRole('button', { name: 'Workspace: Review Crew. Switch workspace' });
    expect(topBar().queryByRole('button', { name: 'Join workspace' })).toBeNull();
    expect(router.state.location.pathname).toBe('/review-crew');
  },
);

test('after an in-place join, keyboard focus moves from the departing button to the next top bar control', async () => {
  const { shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  const join = await joinButton();
  join.focus();

  await userEvent.keyboard('{Enter}');

  await waitFor(() => expect(topBar().queryByRole('button', { name: /^Join/ })).toBeNull());
  expect(document.activeElement).toBe(topBar().getByRole('button', { name: 'Resources' }));
});

test("the Join workspace button leads the top bar's actions, before the help button", async () => {
  const { shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');

  const join = await joinButton();
  const help = topBar().getByRole('button', { name: 'Resources' });

  expect(join.compareDocumentPosition(help)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(
    [...topBar().getAllByRole('button'), ...topBar().queryAllByRole('link')]
      .filter((control) => control.closest('[data-app-header-trailing]') !== null)
      .every(
        (control) =>
          control === join ||
          join.compareDocumentPosition(control) === Node.DOCUMENT_POSITION_FOLLOWING,
      ),
  ).toBe(true);
});

test('the Join workspace button shows that it is joining while the answer is out', async () => {
  const { fake, shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  const join = fake.hold('workspaces.join', { phase: 'answer' });

  await userEvent.click(await joinButton());
  await join.reached;

  const joining = topBar().getByRole('button', { name: 'Joining' });
  expect(joining.getAttribute('aria-busy')).toBe('true');
  expect(joining.getAttribute('aria-disabled')).toBe('true');
  join.release();
  await screen.findByRole('button', { name: 'Workspace: Review Crew. Switch workspace' });
});

test('a join refused because the offer is gone names why and takes the button away', async () => {
  const { fake, router, shownAt } = guestOfReviewCrew({
    companyWorkspaces: [REVIEW_CREW_BY_COMPANY],
  });
  await shownAt('/review-crew');
  const join = await joinButton();
  fake.companyWorkspaces = [];

  await userEvent.click(join);

  await screen.findByText(
    (_, element) =>
      element?.textContent ===
      'You can no longer join Review Crew. Ask one of its admins for an invitation.',
    { selector: '[data-slot="notice-title"]' },
  );
  await waitFor(() =>
    expect(topBar().queryByRole('button', { name: /^Join(ing| workspace)$/ })).toBeNull(),
  );
  expect(router.state.location.pathname).toBe('/review-crew');
});

test('a refused join moves keyboard focus from the departing button to the next top bar control', async () => {
  const { fake, shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  const join = await joinButton();
  fake.companyWorkspaces = [];
  join.focus();

  await userEvent.keyboard('{Enter}');

  await waitFor(() => expect(topBar().queryByRole('button', { name: /^Join/ })).toBeNull());
  expect(document.activeElement).toBe(topBar().getByRole('button', { name: 'Resources' }));
});

test('a refused offer stays gone when the offers cannot be read again', async () => {
  const { fake, shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  const join = await joinButton();
  fake.companyWorkspaces = [];
  fake.failEvery('me.joinableWorkspaces.list', { status: 503 });

  await userEvent.click(join);

  await waitFor(() =>
    expect(topBar().queryByRole('button', { name: /^Join(ing| workspace)$/ })).toBeNull(),
  );
});

test('a refused offer gives way to the offers read again, not only to the offer it removed', async () => {
  const { fake, shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  const join = await joinButton();
  fake.companyWorkspaces = [OTHER_BY_COMPANY];
  const reread = fake.hold('me.joinableWorkspaces.list', { phase: 'answer' });

  await userEvent.click(join);
  await reread.reached;
  await waitFor(() =>
    expect(topBar().queryByRole('button', { name: /^Join(ing| workspace)$/ })).toBeNull(),
  );
  reread.release();

  await screen.findByRole('button', {
    name: /^Workspace: Review Crew, as a guest\..* available to join\. Switch workspace$/,
  });
});

function guestOfTwoWorkspaces() {
  return guestOfReviewCrew({
    sharedFilePages: [[SHARED_FROM_REVIEW_CREW, SHARED_FROM_OTHER]],
    companyWorkspaces: [REVIEW_CREW_BY_COMPANY, OTHER_BY_COMPANY],
  });
}

test('a guest who moves on while one join is out can join the workspace they moved to', async () => {
  const { fake, router, shownAt } = guestOfTwoWorkspaces();
  await shownAt('/review-crew');
  const first = fake.hold('workspaces.join', { phase: 'answer' });
  await userEvent.click(await joinButton());
  await first.reached;
  await router.navigate({ href: '/other' });
  await shownAt('/other');

  await userEvent.click(await joinButton());

  await screen.findByRole('button', { name: 'Workspace: Other. Switch workspace' });
  first.release();
  await screen.findByText((_, element) => element?.textContent === 'You joined Review Crew.', {
    selector: '[data-slot="notice-title"]',
  });
});

test('a refusal for a workspace the guest has left keeps keyboard focus on the Join button they are on', async () => {
  const { fake, router, shownAt } = guestOfTwoWorkspaces();
  await shownAt('/review-crew');
  const first = fake.hold('workspaces.join', { phase: 'request' });
  onTestFinished(() => first.release());
  await userEvent.click(await joinButton());
  await first.reached;
  await router.navigate({ href: '/other' });
  await shownAt('/other');
  const here = await joinButton();
  here.focus();
  fake.companyWorkspaces = [OTHER_BY_COMPANY];

  first.release();

  await screen.findByText(
    (_, element) =>
      element?.textContent ===
      'You can no longer join Review Crew. Ask one of its admins for an invitation.',
    { selector: '[data-slot="notice-title"]' },
  );
  expect(document.activeElement).toBe(here);
});

test('a join that fails for a reason that may pass keeps the button to try again', async () => {
  const { fake, router, shownAt } = guestOfReviewCrew({
    companyWorkspaces: [REVIEW_CREW_BY_COMPANY],
  });
  await shownAt('/review-crew');
  fake.failNext('workspaces.join', { status: 503 });

  await userEvent.click(await joinButton());

  await screen.findByText(
    (_, element) =>
      element?.textContent ===
      'OpenKnowledge is temporarily unavailable. Try again in a few minutes.',
    { selector: '[data-slot="notice-title"]' },
  );
  const again = await joinButton();
  expect(again.getAttribute('aria-disabled')).not.toBe('true');
  expect(router.state.location.pathname).toBe('/review-crew');
});

const HANDBOOK = {
  brainId: SHARED_FROM_REVIEW_CREW.brainId,
  workspaceId: REVIEW_CREW.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  audience: 'team' as const,
  role: 'viewer' as const,
};

function viewerGuestOfHandbook(options: SettingsApiOptions = {}) {
  const shell = renderCloudWebAt(
    '/review-crew/handbook/',
    {
      workspaces: [ACME],
      brains: [HANDBOOK],
      sharedFilePages: [[SHARED_FROM_REVIEW_CREW]],
      companyWorkspaces: [REVIEW_CREW_BY_COMPANY],
      ...options,
    },
    holdBrainSignIns,
  );
  renderWithI18n(<BaseToaster />);
  return shell;
}

test('a viewer guest whose join applies at once can edit the open brain without leaving it', async () => {
  const { fake, shownAt, router } = viewerGuestOfHandbook();
  await shownAt('/review-crew/handbook/');
  await screen.findByText('Brain content');
  expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false });
  const join = fake.hold('workspaces.join', { phase: 'answer' });

  await userEvent.click(await joinButton());
  await join.reached;
  fake.setBrainRole(HANDBOOK.brainId, 'editor');
  join.release();

  await waitFor(() => expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true }));
  expect(topBar().queryByRole('button', { name: /^Join/ })).toBeNull();
  expect(router.state.location.pathname).toBe('/review-crew/handbook/');
});

test.each([
  {
    how: 'is still being applied',
    options: { memberGrants: 'pending' as const },
    prepare: () => undefined,
  },
  {
    how: 'went through but the workspace list could not be read again',
    options: {},
    prepare: (fake: SettingsApiFake) => fake.failEvery('workspaces.list', { status: 503 }),
  },
])('a viewer guest whose membership $how is taken to wait for it', async ({ options, prepare }) => {
  const { fake, shownAt, router } = viewerGuestOfHandbook(options);
  await shownAt('/review-crew/handbook/');
  await screen.findByText('Brain content');
  prepare(fake);

  await userEvent.click(await joinButton());

  await waitFor(
    () =>
      expect(`${router.state.location.pathname}${router.state.location.searchStr}`).toBe(
        '/~/workspaces/ws_review?arrival=joined',
      ),
    { timeout: 5_000 },
  );
});

test('a join whose answer is lost but which went through shows the page as theirs once the workspaces are read again', async () => {
  const { fake, shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  fake.failNext('workspaces.join', { answer: 'none', applied: true });

  await userEvent.click(await joinButton());

  await screen.findByRole('button', { name: 'Workspace: Review Crew. Switch workspace' });
  expect(topBar().queryByRole('button', { name: 'Join workspace' })).toBeNull();
});

test('a viewer guest whose join answer is lost but which went through can edit the open brain without leaving it', async () => {
  const { fake, shownAt, router } = viewerGuestOfHandbook();
  await shownAt('/review-crew/handbook/');
  await screen.findByText('Brain content');
  expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false });
  fake.setBrainRole(HANDBOOK.brainId, 'editor');
  fake.failNext('workspaces.join', { answer: 'none', applied: true });

  await userEvent.click(await joinButton());

  await waitFor(() => expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true }));
  expect(router.state.location.pathname).toBe('/review-crew/handbook/');
});

test('a viewer guest whose invitation join answer is lost but which went through can edit the open brain without leaving it', async () => {
  const { fake, shownAt, router } = viewerGuestOfHandbook({
    companyWorkspaces: [],
    invitationsForYou: [INVITATION_TO_REVIEW_CREW],
  });
  await shownAt('/review-crew/handbook/');
  await screen.findByText('Brain content');
  fake.setBrainRole(HANDBOOK.brainId, 'editor');
  fake.failNext('me.invitations.accept', { answer: 'none', applied: true });

  await userEvent.click(await joinButton());

  await waitFor(() => expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true }));
  expect(router.state.location.pathname).toBe('/review-crew/handbook/');
});

test('a join that is still being applied leaves a guest who has moved on where they went', async () => {
  const { fake, shownAt, router } = viewerGuestOfHandbook({ memberGrants: 'pending' });
  await shownAt('/review-crew/handbook/');
  await screen.findByText('Brain content');
  const join = fake.hold('workspaces.join', { phase: 'answer' });

  await userEvent.click(await joinButton());
  await join.reached;
  await router.navigate({ href: '/acme' });
  await shownAt('/acme');
  expect(topBar().queryByRole('button', { name: /^Join/ })).toBeNull();
  join.release();

  await screen.findByText((_, element) => element?.textContent === 'You joined Review Crew.', {
    selector: '[data-slot="notice-title"]',
  });
  expect(router.state.location.pathname).toBe('/acme');
});

test('a guest whose session has ended is sent to sign in, and back to this page after', async () => {
  const { fake, shownAt } = guestOfReviewCrew({ companyWorkspaces: [REVIEW_CREW_BY_COMPANY] });
  await shownAt('/review-crew');
  onTestFinished(startPageSessionAfresh);
  const navigations = catchPageNavigations();
  const pageAddress = `${location.pathname}${location.search}${location.hash}`;
  fake.failNext('workspaces.join', { status: 401 });

  await userEvent.click(await joinButton());

  await waitFor(() => expect(navigations).toHaveLength(1));
  const target = new URL(String(navigations[0]?.url));
  expect({
    mode: target.searchParams.get('mode'),
    next: target.searchParams.get('next'),
  }).toEqual({ mode: 'login', next: pageAddress });
});

test('in a desktop window, a guest whose session has ended starts the desktop sign-in and stays on the page', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { signIn: async () => ({ kind: 'not-signed-in' }) },
    otherMembers: {
      platform: 'darwin',
      signalThemeApplied: () => {},
      editor: {
        notifyActiveTargetChanged: () => {},
        notifyViewMenuStateChanged: () => {},
        notifyServerCapabilitiesChanged: () => {},
        notifyBackgroundThrottle: () => {},
      },
    },
  });
  const { fake, shownAt, router } = renderCloudWebAt(
    '/review-crew',
    {
      workspaces: [ACME],
      brains: [],
      sharedFilePages: [[SHARED_FROM_REVIEW_CREW]],
      companyWorkspaces: [REVIEW_CREW_BY_COMPANY],
    },
    undefined,
    undefined,
    { windowKind: 'main' },
  );
  await shownAt('/review-crew');
  onTestFinished(startPageSessionAfresh);
  const navigations = catchPageNavigations();
  fake.failNext('workspaces.join', { status: 401 });

  await userEvent.click(await joinButton());

  await waitFor(() => expect(bridge.requests.signIn).toHaveLength(1));
  expect(navigations).toEqual([]);
  expect(router.state.location.pathname).toBe('/review-crew');
});

test('a guest is offered only the workspace on screen, not another one open to them', async () => {
  const { shownAt } = guestOfReviewCrew({
    companyWorkspaces: [
      { ...REVIEW_CREW_BY_COMPANY, id: 'ws_other', alias: 'other', name: 'Other' },
    ],
  });
  await shownAt('/review-crew');
  await guestHomeShown();
  await screen.findByRole('button', {
    name: /^Workspace: Review Crew, as a guest\..* available to join\. Switch workspace$/,
  });

  expect(topBar().queryByRole('button', { name: 'Join workspace' })).toBeNull();
});

test('a guest with no workspace yet goes to the setup join form for that workspace, and Back returns to the page', async () => {
  const { fake, router, shownAt } = guestOfReviewCrew({
    workspaces: [],
    companyWorkspaces: [REVIEW_CREW_BY_COMPANY],
  });
  await shownAt('/review-crew');

  await userEvent.click(await joinButton());

  await shownAt('/setup');
  expect(router.state.location.search).toMatchObject({ join: REVIEW_CREW.workspaceId });
  await screen.findByRole('heading', { level: 1, name: 'Join Review Crew' });
  expect(screen.getByRole('textbox', { name: 'Your name' })).toBeTruthy();
  expect(fake.requests.some((request) => request.operation === 'workspaces.join')).toBe(false);

  router.history.back();

  await shownAt('/review-crew');
});
