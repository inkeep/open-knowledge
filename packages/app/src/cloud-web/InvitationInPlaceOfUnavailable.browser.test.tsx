import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { toast } from '@/lib/toast';
import {
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { openShellPage } from './brain-switch';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { shellQueries, signedInAccountQueryOptions } from './shell-data';
import { INVITATION_TO_NORTHWIND } from './workspace-join.test-helper';

let navigations: ReturnType<typeof recordDocumentNavigations>;

function replacedUrls(): string[] {
  return navigations.all.filter((entry) => entry.type === 'replace').map((entry) => entry.url);
}

const { submitSubscribe } = vi.hoisted(() => ({
  submitSubscribe: vi.fn<typeof import('@/lib/subscribe').submitSubscribe>(),
}));

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

beforeEach(async () => {
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
  await page.viewport(1280, 800);
  navigations = recordDocumentNavigations();
});

afterEach(() => {
  cleanupCloudWeb();
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

const FILE_INVITATION = {
  kind: 'document' as const,
  id: 'finv-roadmap',
  documentId: '3f6b8d21-9c4e-4a7b-b2d5-1e8f0c6a9d34',
  email: SETTINGS_API_ACCOUNT.email,
  role: 'viewer' as const,
  status: 'pending',
  acceptedByYou: false,
  workspaceId: 'ws_northwind',
  workspaceAlias: 'northwind',
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
  brainAlias: 'handbook',
  workspaceName: 'Northwind',
  invitedBy: {
    id: 'user-inviter',
    name: 'Ada Park',
    image: null,
    email: 'inviter@example.test',
  },
  documentTitle: 'Q4 roadmap',
  path: 'Q4 roadmap.md',
  createdAt: '2026-12-01T12:00:00.000Z',
  expiresAt: '2027-01-01T12:00:00.000Z',
};

const OTHER_BRAIN_FILE_INVITATION = {
  ...FILE_INVITATION,
  id: 'finv-other',
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c71',
  brainAlias: 'plans',
  documentTitle: 'Other plan',
  path: 'Other plan.md',
};

const readsDocumentInvitations = (request: { readonly params: Readonly<Record<string, string>> }) =>
  request.params.kind === 'document';

const OPENED_FILE = '/northwind/handbook/~/Q4%20roadmap.md';

const UNAVAILABLE = "This page isn't available";

function openRefusedPage(options: Parameters<typeof renderCloudWebAt>[1]) {
  return renderCloudWebAt('/northwind/handbook/#/Q4%20roadmap.md', {
    workspaces: [ACME],
    brains: [],
    ...options,
  });
}

function unavailableHeading() {
  return screen.queryByRole('heading', { level: 1, name: UNAVAILABLE });
}

function loadingStatus() {
  return screen.queryAllByRole('status').find((status) => status.textContent === 'Loading') ?? null;
}

function pageSkeleton() {
  return document.querySelector('[data-slot="project-skeleton"]');
}

function acceptsOf(fake: ReturnType<typeof openRefusedPage>['fake']) {
  return fake.requests.filter((request) => request.operation === 'me.invitations.accept');
}

test('a refused page accepts only the invitation to the page the link names, once, and opens it without showing the unavailable page', async () => {
  const sameNamesElsewhere = {
    ...FILE_INVITATION,
    id: 'finv-elsewhere',
    workspaceId: 'ws_elsewhere',
    workspaceAlias: 'elsewhere',
    createdAt: '2026-12-05T12:00:00.000Z',
  };
  const newerOtherPage = {
    ...FILE_INVITATION,
    id: 'finv-onboarding',
    documentTitle: 'Onboarding',
    path: 'Onboarding.md',
    createdAt: '2026-12-04T12:00:00.000Z',
  };
  const { fake } = openRefusedPage({
    fileInvitationsForYou: [
      sameNamesElsewhere,
      newerOtherPage,
      FILE_INVITATION,
      OTHER_BRAIN_FILE_INVITATION,
    ],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    if (document.body.textContent?.includes(UNAVAILABLE)) seen.push(UNAVAILABLE);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());

  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));

  expect(acceptsOf(fake).map((request) => request.params.invitationId)).toEqual(['finv-roadmap']);
  expect(fake.fileInvitationsForYou.map((invitation) => invitation.id)).toEqual([
    'finv-elsewhere',
    'finv-onboarding',
    'finv-other',
  ]);
  expect(replacedUrls()).toHaveLength(1);
  expect(seen).toEqual([]);
  expect(screen.queryByRole('button', { name: /^Join/ })).toBeNull();
});

test('a link that names no page, or names one that two invitations match, accepts nothing and offers the workspace invitation', async () => {
  const duplicate = { ...FILE_INVITATION, id: 'finv-duplicate' };
  const brainOnly = renderCloudWebAt('/northwind/handbook/', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [FILE_INVITATION],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect(acceptsOf(brainOnly.fake)).toEqual([]);
  cleanupCloudWeb();

  const ambiguous = openRefusedPage({
    fileInvitationsForYou: [FILE_INVITATION, duplicate],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect(acceptsOf(ambiguous.fake)).toEqual([]);
});

test('a link that names no page and has no workspace invitation is the unavailable page', async () => {
  const { fake } = renderCloudWebAt('/northwind/handbook/', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [FILE_INVITATION],
  });

  await screen.findByRole('heading', { level: 1, name: "This brain isn't available" });
  expect(screen.queryByRole('button', { name: /^Join/ })).toBeNull();
  expect(acceptsOf(fake)).toEqual([]);
});

test('the workspace Join card stays out of sight until the file lookup has answered', async () => {
  const { fake } = openRefusedPage({
    fileInvitationsForYou: [FILE_INVITATION],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  const files = fake.hold('me.invitations.list', { only: readsDocumentInvitations });
  await files.reached;
  await waitFor(() =>
    expect(
      queryClient.getQueryData(shellQueries(SETTINGS_API_ACCOUNT.id).invitationsForYou().queryKey),
    ).toBeDefined(),
  );
  await act(async () => {});

  expect(screen.queryByRole('button', { name: /^Join/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
  expect(unavailableHeading()).toBeNull();
  expect(screen.getByText('Loading')).toBeTruthy();

  files.release();
  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));
  expect(screen.queryByRole('button', { name: /^Join/ })).toBeNull();
});

test('an invitation list cached from an earlier visit does not decide which invitation this arrival accepts', async () => {
  const stale = { ...FILE_INVITATION, id: 'finv-stale' };
  const { fake, router, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [stale],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  await shownAt('/acme');
  await queryClient.fetchQuery(shellQueries(SETTINGS_API_ACCOUNT.id).fileInvitationsForYou());
  fake.fileInvitationsForYou = [FILE_INVITATION];

  await router.navigate({ href: '/northwind/handbook/#/Q4%20roadmap.md' });

  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));
  expect(acceptsOf(fake).map((request) => request.params.invitationId)).toEqual(['finv-roadmap']);
});

test('an automatic open that a later navigation outran ends the opening screen, keeps the visitor where they are, and Try again opens the file without accepting again', async () => {
  const { fake, router } = openRefusedPage({
    fileInvitationsForYou: [FILE_INVITATION],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  const accept = fake.hold('me.invitations.accept');
  await accept.reached;
  await openShellPage(router, {
    name: 'Home',
    arrivalPath: '/',
    focus: 'stay',
    navigate: async () => {},
  });

  accept.release();

  await screen.findByTestId('page-file-invitation-accepted');
  expect(pageSkeleton()).toBeNull();
  expect(router.state.location.pathname).toBe('/northwind/handbook/');
  expect(replacedUrls()).toEqual([]);
  expect(acceptsOf(fake)).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));
  expect(acceptsOf(fake)).toHaveLength(1);
});

test('a refused page keeps showing the page loading, not the unavailable page or an invitation screen, while its invitations are being read and accepted', async () => {
  const { fake } = openRefusedPage({
    fileInvitationsForYou: [FILE_INVITATION],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  const read = fake.hold('me.invitations.list', { only: readsDocumentInvitations });
  await read.reached;
  await waitFor(() => expect(loadingStatus()).not.toBeNull());
  expect(pageSkeleton()).not.toBeNull();
  expect(unavailableHeading()).toBeNull();

  const accept = fake.hold('me.invitations.accept');
  read.release();
  await accept.reached;
  await act(async () => {});
  expect(pageSkeleton()).not.toBeNull();
  expect(loadingStatus()).not.toBeNull();
  expect(screen.queryByText('Opening your invitation')).toBeNull();
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  expect(unavailableHeading()).toBeNull();
  accept.release();
  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));
});

test('a file invitation that can no longer be used shows the invitation error card, not the unavailable page', async () => {
  const { fake, router } = openRefusedPage({ fileInvitationsForYou: [FILE_INVITATION] });
  fake.failNext('me.invitations.accept', { status: 404 });

  await screen.findByRole('heading', { level: 1, name: 'This invitation is no longer valid' });
  expect(screen.getByText('Ask Ada Park for a new invitation.')).toBeTruthy();
  expect(unavailableHeading()).toBeNull();
  expect(router.state.location.pathname).toBe('/northwind/handbook/');
  expect(acceptsOf(fake)).toHaveLength(1);
});

test('a file invitation that fails to accept for another reason says why and Try again accepts it again', async () => {
  const { fake } = openRefusedPage({
    fileInvitationsForYou: [FILE_INVITATION],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  fake.failNext('me.invitations.accept', { status: 503 });

  await screen.findByText('OpenKnowledge is temporarily unavailable. Try again in a few minutes.');
  expect(
    screen.getByRole('heading', { level: 1, name: 'Ada Park shared Q4 roadmap with you' }),
  ).toBeTruthy();
  expect(unavailableHeading()).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));
  expect(acceptsOf(fake)).toHaveLength(2);
});

test('Try again keeps keyboard focus on its button and sends one accept while the retry is in flight', async () => {
  const { fake } = openRefusedPage({
    fileInvitationsForYou: [FILE_INVITATION],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  fake.failNext('me.invitations.accept', { status: 503 });
  const tryAgain = await screen.findByRole('button', { name: 'Try again' });
  const retry = fake.hold('me.invitations.accept');

  await userEvent.click(tryAgain);
  await retry.reached;

  expect(document.activeElement).toBe(tryAgain);
  expect(tryAgain.getAttribute('aria-busy')).toBe('true');
  expect(
    screen
      .getAllByRole('status')
      .some((status) => status.textContent === 'Opening your invitation'),
  ).toBe(true);
  tryAgain.click();
  retry.release();
  await waitFor(() => expect(replacedUrls()).toContain(resolvedHref(OPENED_FILE)));
  expect(acceptsOf(fake)).toHaveLength(2);
});

test('a file invitation held back because the workspace is read-only says it is still pending, not just try again', async () => {
  const { fake } = openRefusedPage({ fileInvitationsForYou: [FILE_INVITATION] });
  fake.failNext('me.invitations.accept', {
    status: 409,
    code: 'WORKSPACE_READ_ONLY',
    data: { reasons: ['workspace_read_only'] },
  });

  await screen.findByRole('heading', { level: 1, name: 'This invitation is still pending' });
  expect(
    screen.getByText('This workspace is read-only until a workspace owner subscribes.'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test("an invitation to a same-named page in another brain of the workspace is never accepted for this brain's link", async () => {
  const sameNameOtherBrain = {
    ...OTHER_BRAIN_FILE_INVITATION,
    id: 'finv-same-name-other-brain',
    documentTitle: FILE_INVITATION.documentTitle,
  };
  const { fake } = openRefusedPage({ fileInvitationsForYou: [sameNameOtherBrain] });

  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(acceptsOf(fake)).toEqual([]);
  expect(replacedUrls()).toEqual([]);
});

async function joinRefusedWith(
  failure: Parameters<ReturnType<typeof renderCloudWebAt>['fake']['failNext']>[1],
) {
  const { fake } = renderCloudWebAt('/northwind/handbook/', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  fake.failNext('me.invitations.accept', failure);
  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));
}

test.each([
  ['a not-found answer', { status: 404 }],
  ['a refusal with no reason', { status: 403 }],
  [
    'a conflict this page does not know',
    { status: 409, code: 'A_LATER_CAUSE', uncheckedData: undefined },
  ],
] as const)(
  'a Join refused with %s asks the inviter for a new invitation',
  async (_name, failure) => {
    await joinRefusedWith(failure);

    const refusal = await screen.findByTestId('invitation-refused');
    expect(refusal.textContent).toContain('Ask Ada Park for a new invitation.');
    expect(refusal.textContent).not.toContain('contact support');
  },
);

test('a Join that fails without being refused stays retryable instead of sending the invitee to support', async () => {
  await joinRefusedWith({ status: 400 });

  await screen.findByTestId('invitation-action-unavailable');
  expect(screen.queryByTestId('invitation-refused')).toBeNull();
  expect(screen.getByRole('button', { name: 'Join Northwind' })).toBeTruthy();
});

test("a retry that ends on a different card moves focus to that card's heading", async () => {
  const { fake } = openRefusedPage({ fileInvitationsForYou: [FILE_INVITATION] });
  fake.failNext('me.invitations.accept', { status: 503 });
  const tryAgain = await screen.findByRole('button', { name: 'Try again' });
  fake.failNext('me.invitations.accept', { status: 404 });

  await userEvent.click(tryAgain);

  const heading = await screen.findByRole('heading', {
    level: 1,
    name: 'This invitation is no longer valid',
  });
  await waitFor(() => expect(document.activeElement).toBe(heading));
});

test('a refused page with no matching invitation is the unavailable page, unchanged', async () => {
  openRefusedPage({
    fileInvitationsForYou: [OTHER_BRAIN_FILE_INVITATION],
    invitationsForYou: [{ ...INVITATION_TO_NORTHWIND, workspaceAlias: 'elsewhere' }],
  });

  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(screen.queryByText(/shared .* with you/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Go to Home' })).toBeTruthy();
});

test('a refused address without a page extension is the unavailable page and accepts no invitation to the page of that name', async () => {
  const { fake } = renderCloudWebAt('/northwind/handbook/#/Q4%20roadmap', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [FILE_INVITATION],
  });

  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(screen.queryByText(/shared .* with you/)).toBeNull();
  expect(acceptsOf(fake)).toEqual([]);
  expect(replacedUrls()).toEqual([]);
});

test('a refused address accepts only the invitation to its exact path, for pages and text documents alike', async () => {
  const setupPage = {
    ...FILE_INVITATION,
    id: 'finv-setup',
    documentTitle: 'setup',
    path: 'guides/setup.md',
  };
  const configFile = {
    ...FILE_INVITATION,
    id: 'finv-config',
    documentTitle: 'config.yaml',
    path: 'config.yaml',
  };

  const otherExtension = renderCloudWebAt('/northwind/handbook/#/guides/setup.mdx', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [setupPage],
  });
  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(acceptsOf(otherExtension.fake)).toEqual([]);
  cleanupCloudWeb();

  const otherFolder = renderCloudWebAt('/northwind/handbook/#/archive/setup.md', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [setupPage],
  });
  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(acceptsOf(otherFolder.fake)).toEqual([]);
  cleanupCloudWeb();

  const textDocument = renderCloudWebAt('/northwind/handbook/#/config.yaml', {
    workspaces: [ACME],
    brains: [],
    fileInvitationsForYou: [configFile, setupPage],
    fileInvitationBrainPath: '/northwind/handbook',
  });
  await waitFor(() =>
    expect(replacedUrls()).toContain(resolvedHref('/northwind/handbook/~/config.yaml')),
  );
  expect(acceptsOf(textDocument.fake).map((request) => request.params.invitationId)).toEqual([
    'finv-config',
  ]);
  expect(unavailableHeading()).toBeNull();
});

test('a refused page falls back to the unavailable page when the invitations cannot be read', async () => {
  const { fake } = openRefusedPage({ fileInvitationsForYou: [FILE_INVITATION] });
  fake.failEvery('me.invitations.list', { status: 400 }, readsDocumentInvitations);

  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(screen.queryByText(/shared .* with you/)).toBeNull();
  expect(acceptsOf(fake)).toEqual([]);
});

test('a refused page with only a workspace invitation shows the join card for that workspace', async () => {
  openRefusedPage({ invitationsForYou: [INVITATION_TO_NORTHWIND] });

  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect(unavailableHeading()).toBeNull();
});

test('a workspace you cannot open shows its join card, and Join accepts it and opens the workspace', async () => {
  const { fake, shownAt } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });

  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect(unavailableHeading()).toBeNull();
  expect(fake.invitationsForYou).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));

  await screen.findByRole('button', { name: /^Workspace: Northwind/ });
  expect(screen.queryByRole('heading', { level: 1, name: 'Join Northwind' })).toBeNull();
  await shownAt('/northwind');
  expect(fake.invitationsForYou).toEqual([]);
});

test('a Join the server refuses settles the card: the refusal shows and Join and Decline work again', async () => {
  const { fake } = renderCloudWebAt('/northwind/handbook/', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  renderWithI18n(<BaseToaster />);
  await toasterShows();
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  fake.failNext('me.invitations.accept', { status: 404 });

  const readsBefore = workspaceListReads(fake);
  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));

  const refusal = await screen.findByTestId('invitation-refused');
  expect(refusal.textContent).toContain('Ask Ada Park for a new invitation.');
  await settleAfterAnswer(fake, readsBefore);
  expect(screen.getAllByText(/cannot be accepted right now/)).toHaveLength(1);
  expect(screen.getAllByRole('main')).toHaveLength(1);
  const join = screen.getByRole('button', { name: 'Join Northwind' });
  expect(join.getAttribute('aria-disabled')).not.toBe('true');
  expect(screen.getByRole('button', { name: 'Decline' }).hasAttribute('disabled')).toBe(false);
});

function workspaceListReads(fake: ReturnType<typeof renderCloudWebAt>['fake']): number {
  return fake.requests.filter(
    (request) => request.operation === 'me.invitations.list' && request.params.kind !== 'document',
  ).length;
}

async function settleAfterAnswer(
  fake: ReturnType<typeof renderCloudWebAt>['fake'],
  readsBefore: number,
) {
  await waitFor(() => expect(workspaceListReads(fake)).toBeGreaterThan(readsBefore));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await act(async () => {});
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await act(async () => {});
}

async function toasterShows() {
  toast.show({ title: 'toaster probe' });
  await screen.findByText('toaster probe');
}

function watchForUnavailablePage(): string[] {
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    if (document.body.textContent?.includes(UNAVAILABLE)) seen.push(UNAVAILABLE);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return seen;
}

test('a Join refused because the invitation was answered in another tab keeps the card with the refusal, even when the lists then drop it', async () => {
  const { fake } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  const seen = watchForUnavailablePage();
  const readsBefore = workspaceListReads(fake);
  fake.invitationsForYou = [];
  fake.failNext('me.invitations.accept', {
    status: 409,
    data: { reason: 'invitation_unusable', retryable: false },
  });

  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));

  const refusal = await screen.findByTestId('invitation-refused');
  expect(refusal.textContent).toContain('Ask Ada Park for a new invitation.');
  await settleAfterAnswer(fake, readsBefore);
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect((await screen.findByTestId('invitation-refused')).textContent).toContain(
    'Ask Ada Park for a new invitation.',
  );
  expect(seen).toEqual([]);
});

test('a Decline refused because the invitation was answered in another tab keeps the card with the refusal, even when the lists then drop it', async () => {
  const { fake } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  const seen = watchForUnavailablePage();
  const readsBefore = workspaceListReads(fake);
  fake.invitationsForYou = [];
  fake.failNext('me.invitations.decline', {
    status: 409,
    data: { reason: 'invitation_unusable', retryable: false },
  });

  await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Decline' }));

  const refusal = await screen.findByTestId('invitation-refused');
  expect(refusal.textContent).toContain('Ask Ada Park for a new invitation.');
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await settleAfterAnswer(fake, readsBefore);
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect((await screen.findByTestId('invitation-refused')).textContent).toContain(
    'Ask Ada Park for a new invitation.',
  );
  expect(seen).toEqual([]);
});

const UNUSABLE_409 = {
  status: 409,
  data: { reason: 'invitation_unusable', retryable: false },
} as const;

test('a card kept after a refusal gives way to a later read that lists a reissued invitation, which Join accepts', async () => {
  const { fake, shownAt } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  fake.invitationsForYou = [];
  fake.failNext('me.invitations.accept', UNUSABLE_409);
  const readsBefore = workspaceListReads(fake);
  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));
  await settleAfterAnswer(fake, readsBefore);
  await screen.findByTestId('invitation-refused');

  fake.invitationsForYou = [{ ...INVITATION_TO_NORTHWIND, id: 'inv-reissued' }];
  await queryClient.invalidateQueries({
    queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).invitationsForYou(),
  });

  await waitFor(() => expect(screen.queryByTestId('invitation-refused')).toBeNull());
  await userEvent.click(await screen.findByRole('button', { name: 'Join Northwind' }));
  await waitFor(() => expect(acceptsOf(fake).at(-1)?.params.invitationId).toBe('inv-reissued'));
  await screen.findByRole('button', { name: /^Workspace: Northwind/ });
  await shownAt('/northwind');
});

test('going Back to a refused arrival shows the invitation that is pending now, not the refused one', async () => {
  const { fake, router, shownAt } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  fake.invitationsForYou = [];
  fake.failNext('me.invitations.accept', UNUSABLE_409);
  const readsBefore = workspaceListReads(fake);
  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));
  await settleAfterAnswer(fake, readsBefore);
  await screen.findByTestId('invitation-refused');
  await router.navigate({ to: '/acme' });
  await shownAt('/acme');
  fake.invitationsForYou = [{ ...INVITATION_TO_NORTHWIND, id: 'inv-reissued' }];

  router.history.back();

  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  await waitFor(() => expect(screen.queryByTestId('invitation-refused')).toBeNull());
  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));
  await waitFor(() => expect(acceptsOf(fake).at(-1)?.params.invitationId).toBe('inv-reissued'));
  await screen.findByRole('button', { name: /^Workspace: Northwind/ });
  await shownAt('/northwind');
});

test('a name saved before a refused Join still refreshes the shell account read', async () => {
  const emailAccount = {
    ...SETTINGS_API_ACCOUNT,
    name: SETTINGS_API_ACCOUNT.email,
    signInName: SETTINGS_API_ACCOUNT.email,
  };
  const { fake } = renderCloudWebAt('/northwind', {
    account: emailAccount,
    workspaces: [],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('textbox', { name: 'Your name' });
  fake.failNext('me.invitations.accept', UNUSABLE_409);
  const readsBefore = fake.requests.filter((request) => request.operation === 'me.get').length;

  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));

  await screen.findByTestId('invitation-refused');
  expect(fake.requests.filter((request) => request.operation === 'me.update')).toHaveLength(1);
  await waitFor(() =>
    expect(
      fake.requests.filter((request) => request.operation === 'me.get').length,
    ).toBeGreaterThan(readsBefore),
  );
});

test('a card taller than a short window can be scrolled to its top', async () => {
  await page.viewport(1280, 220);
  renderCloudWebAt('/northwind', {
    workspaces: [],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  const heading = await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  await screen.findByRole('textbox', { name: 'Your name' });
  const scroller = (() => {
    for (let node = heading.parentElement; node !== null; node = node.parentElement) {
      const { overflowY } = getComputedStyle(node);
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight)
        return node;
    }
    return null;
  })();
  if (scroller === null) throw new Error('Expected the card to overflow a scrolling page');

  scroller.scrollTop = 0;

  expect(heading.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    scroller.getBoundingClientRect().top - 0.5,
  );
});

test('a Decline the server refuses closes the confirmation and leaves the card usable', async () => {
  const { fake } = renderCloudWebAt('/northwind/handbook/', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  renderWithI18n(<BaseToaster />);
  await toasterShows();
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  fake.failNext('me.invitations.decline', { status: 404 });

  const readsBefore = workspaceListReads(fake);
  await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Decline' }));

  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await screen.findByTestId('invitation-refused');
  await settleAfterAnswer(fake, readsBefore);
  expect(screen.getAllByText(/cannot be accepted right now/)).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Decline' }).hasAttribute('disabled')).toBe(false);
  expect(screen.getByRole('button', { name: 'Join Northwind' })).toBeTruthy();
});

test('a declined invitation leaves the shared invitation list at once, even while the list is being read again', async () => {
  const { fake } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  const reread = fake.hold('me.invitations.list', {
    only: (request) => request.params.kind !== 'document',
  });
  onTestFinished(() => reread.release());

  await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Decline' }));

  await waitFor(() =>
    expect(
      queryClient.getQueryData<{ items: unknown[] }>(
        shellQueries(SETTINGS_API_ACCOUNT.id).invitationsForYou().queryKey,
      )?.items,
    ).toEqual([]),
  );
});

test('a person with no workspace yet is asked for a name and the newsletter, and Join saves the name, joins, then subscribes', async () => {
  const { fake } = renderCloudWebAt('/northwind', {
    workspaces: [],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  const name = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Your name' });
  expect(name.value).toBe('Sam');
  const newsletter = screen.getByRole('checkbox', { name: 'Email me product updates and tips' });
  expect(newsletter.getAttribute('aria-checked')).toBe('false');

  await userEvent.fill(name, ' Grace Hopper ');
  await userEvent.click(screen.getByText('Email me product updates and tips'));
  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));

  await waitFor(() =>
    expect(submitSubscribe.mock.calls).toEqual([[SETTINGS_API_ACCOUNT.email, 'onboarding']]),
  );
  const operations = fake.requests.map((request) => request.operation);
  const update = fake.requests.find((request) => request.operation === 'me.update');
  expect(update?.body).toEqual({ name: 'Grace Hopper' });
  expect(operations.indexOf('me.update')).toBeLessThan(operations.indexOf('me.invitations.accept'));
  expect(fake.invitationsForYou).toEqual([]);
});

test('an unedited Join saves the prefilled name and the shell reads the account again to show it', async () => {
  const emailAccount = {
    ...SETTINGS_API_ACCOUNT,
    name: SETTINGS_API_ACCOUNT.email,
    signInName: SETTINGS_API_ACCOUNT.email,
  };
  const { fake } = renderCloudWebAt('/northwind', {
    account: emailAccount,
    workspaces: [],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  const name = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Your name' });
  expect(name.value).toBe('Sam');
  const readsBefore = fake.requests.filter((request) => request.operation === 'me.get').length;

  await userEvent.click(screen.getByRole('button', { name: 'Join Northwind' }));

  await waitFor(() =>
    expect(fake.requests.filter((request) => request.operation === 'me.update')).toHaveLength(1),
  );
  expect(fake.requests.find((request) => request.operation === 'me.update')?.body).toEqual({
    name: 'Sam',
  });
  await waitFor(() =>
    expect(
      fake.requests.filter((request) => request.operation === 'me.get').length,
    ).toBeGreaterThan(readsBefore),
  );
  await waitFor(() =>
    expect(
      queryClient.getQueryData<{ name: string }>(
        signedInAccountQueryOptions(SETTINGS_API_ACCOUNT.id).queryKey,
      )?.name,
    ).toBe('Sam'),
  );
});

test('a person who already has a workspace is asked for neither a name nor the newsletter', async () => {
  renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });

  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });
  expect(screen.queryByRole('textbox', { name: 'Your name' })).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

test('Decline on the join card declines the invitation after confirming', async () => {
  const { fake } = renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [INVITATION_TO_NORTHWIND],
  });
  await screen.findByRole('heading', { level: 1, name: 'Join Northwind' });

  await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Decline' }));

  await waitFor(() => expect(fake.invitationsForYou).toEqual([]));
});

test('a workspace page with no matching invitation is the unavailable page, unchanged', async () => {
  renderCloudWebAt('/northwind', {
    workspaces: [ACME],
    brains: [],
    invitationsForYou: [{ ...INVITATION_TO_NORTHWIND, workspaceAlias: 'elsewhere' }],
    fileInvitationsForYou: [FILE_INVITATION],
  });

  await screen.findByRole('heading', { level: 1, name: UNAVAILABLE });
  expect(screen.queryByRole('button', { name: /^Join/ })).toBeNull();
});
