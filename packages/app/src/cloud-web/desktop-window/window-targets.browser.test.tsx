import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE } from '@inkeep/openknowledge-core/local-api';
import {
  documentCapabilities,
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { WindowTargetSchema } from '@inkeep/openknowledge-core/shell-bridge';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { cleanup } from '@testing-library/react';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { rememberThisComputerAsLastPlace } from '@/lib/last-open-brain';
import { resetPageAccountForTests } from '@/lib/page-account';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { openSharedFile, takePlaceInNavigationOrder } from '../brain-switch';
import { sharedFileTarget } from '../shared-file-target';
import type { SharedFile } from '../shared-files';
import { resetShellAccountExitForTests } from '../shell-data';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type DesktopWindowOptions,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { goToWindowTarget } from './window-targets';

const WORKSPACE = {
  id: 'ws_acme',
  alias: 'acme',
  description: '',
  name: 'Acme',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  role: 'member',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: { status: 'none', endsAt: null },
  basePlanId: null,
  capabilities: {
    ...workspaceCapabilities(
      workspaceCapabilityInputs({ permissions: { membership: 'applied', granted: new Set() } }),
    ).capabilities,
    leave: { allowed: true, reasons: [] },
  },
} satisfies PublicApiOutputs['workspaces']['list']['items'][number];
const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const FILE: SharedFile = {
  id: '00000000-0000-4000-8000-0000000000f1',
  brainId: BRAIN_ID,
  title: 'Launch plan',
  sharedBy: { userId: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
  grantVersion: 'grant_1',
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspace: { workspaceId: WORKSPACE.id, alias: WORKSPACE.alias, name: WORKSPACE.name },
  url: 'https://example.com/acme/handbook/~/plans/Launch%20plan.md',
};
const OTHER_FILE: SharedFile = {
  ...FILE,
  id: '00000000-0000-4000-8000-0000000000f2',
  title: 'Budget',
  url: 'https://example.com/acme/handbook/~/plans/Budget.md',
};
const FILE_TEXT = 'Review the public launch checklist.';
const pagePath = (file: SharedFile) => new URL(file.url).pathname;
const fileLookup: { held: Promise<void> | null } = { held: null };
const staleFirstRead: { held: Promise<void> | null } = { held: null };
type SharedFilesList = 'answers' | 'unavailable' | 'later-page-fails' | 'first-read-stale';
const NOTICE = WindowTargetSchema.parse({
  kind: 'notice',
  account: { server: DESKTOP_CLOUD_SERVER, accountId: SETTINGS_API_ACCOUNT.userId },
  workspaceId: WORKSPACE.id,
  brainId: BRAIN_ID,
  subject: { kind: 'document', id: FILE.id },
});

const ANOTHER_ACCOUNT_ID = 'user_another_account_000000000000';
const ANOTHER_ACCOUNT_NOTICE = WindowTargetSchema.parse({
  ...NOTICE,
  account: { server: DESKTOP_CLOUD_SERVER, accountId: ANOTHER_ACCOUNT_ID },
});
const sharedFilesReadsFor: (string | null)[] = [];

function principalMismatch(): Response {
  return Response.json(
    {
      defined: false,
      code: 'CONFLICT',
      message: 'This request was made for a different account.',
      data: { reason: 'principal_mismatch' },
    },
    {
      status: 409,
      headers: { 'cache-control': 'no-store', 'openknowledge-auth-error': 'principal_mismatch' },
    },
  );
}

function notFound(): Response {
  const { body, headers, status } = publicApiErrorEnvelope('NOT_FOUND', 'Not found');
  return new Response(body, { headers, status });
}

function sharedFilesUnavailable(): Response {
  const { body, headers, status } = publicApiErrorEnvelope(
    'SERVICE_UNAVAILABLE',
    'A shared file could not be located',
  );
  return new Response(body, { headers, status });
}

function answerFileShare(
  endpoint: LocalEndpointStandIn,
  items: readonly SharedFile[],
  sharedFilesList: SharedFilesList,
): void {
  answerDesktopAccount(endpoint, () => true);
  endpoint.answerCloud('workspaces.list', () => ({ items: [WORKSPACE], nextCursor: null }));
  endpoint.answerCloud('workspaces.get', () => WORKSPACE);
  for (const operation of [
    'brains.list',
    'me.invitations.list',
    'me.joinableWorkspaces.list',
  ] as const)
    endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.sharedDocuments.list', async (request) => {
    const principal = request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId);
    sharedFilesReadsFor.push(principal);
    await fileLookup.held;
    if (principal !== SETTINGS_API_ACCOUNT.userId) return principalMismatch();
    if (sharedFilesList === 'unavailable') return sharedFilesUnavailable();
    if (sharedFilesList === 'later-page-fails') {
      if (new URL(request.url).searchParams.has('cursor')) return sharedFilesUnavailable();
      return { items: [...items], nextCursor: 'page-2' };
    }
    if (sharedFilesList === 'first-read-stale' && sharedFilesReadsFor.length === 1) {
      await staleFirstRead.held;
      return { items: items.filter((item) => item.id !== FILE.id), nextCursor: null };
    }
    return { items: [...items], nextCursor: null };
  });
  endpoint.answerCloud('workspaces.brains.get', notFound);
  const fileEntry = {
    kind: 'document',
    id: FILE.id,
    brainId: BRAIN_ID,
    path: 'plans/Launch plan.md',
    createdAt: '2026-11-03T14:29:52.642Z',
    updatedAt: '2026-11-03T14:29:52.642Z',
    title: FILE.title,
    documentType: 'markdown',
    size: FILE_TEXT.length,
    version: '1.1',
    executable: false,
    ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
  } satisfies PublicApiOutputs['brains']['documents']['lookup'];
  const resolvableEntries = [
    fileEntry,
    { ...fileEntry, id: OTHER_FILE.id, title: OTHER_FILE.title, path: 'plans/Budget.md' },
  ];
  endpoint.answerCloud('brains.documents.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path');
    return resolvableEntries.find((entry) => entry.path === path) ?? notFound();
  });
  endpoint.answerCloud('brains.documents.get', (request) => {
    const documentId = decodeURIComponent(new URL(request.url).pathname.split('/').at(-1) ?? '');
    return resolvableEntries.find((entry) => entry.id === documentId) ?? notFound();
  });
}

function desktopWindow(
  arrival: Pick<DesktopWindowOptions, 'startTarget' | 'startAddress' | 'beforeStart'>,
  files: readonly SharedFile[] = [OTHER_FILE, FILE],
  sharedFilesList: SharedFilesList = 'answers',
) {
  const DocumentSocket = brainDocumentSocket(FILE_TEXT);
  class RelayedDocumentSocket extends DocumentSocket {
    constructor(url: string | URL) {
      super(url);
      assert(this instanceof FakeCollabSocket);
      this.addEventListener('open', () => this.receive(LOCAL_ENDPOINT_RELAY_JOINED_MESSAGE));
    }
  }
  vi.stubGlobal('WebSocket', RelayedDocumentSocket);
  return openDesktopWindow({
    windowKind: 'main',
    answers: { recentBrains: () => [] },
    prepare: (endpoint) => answerFileShare(endpoint, files, sharedFilesList),
    ...arrival,
  });
}

async function expectSharedFileShown() {
  await expect.element(page.getByText(FILE_TEXT, { exact: true })).toBeVisible();
}

async function expectCurrentSharedFile(file: SharedFile) {
  const sidebar = page.getByRole('button', { name: 'Workspace sidebar' });
  await expect.element(sidebar).toBeVisible();
  if (sidebar.element().getAttribute('aria-expanded') === 'false') await sidebar.click();
  const link = page
    .getByRole('list', { name: 'Shared with you' })
    .getByRole('link', { name: file.title, exact: true });
  await expect.element(link).toHaveAttribute('href', pagePath(file));
  await expect.element(link).toHaveAttribute('aria-current', 'page');
}

async function expectSharedFileOpen() {
  await expectSharedFileShown();
  await expectCurrentSharedFile(FILE);
  expect(new Set(sharedFilesReadsFor)).toEqual(new Set([SETTINGS_API_ACCOUNT.userId]));
}

function expectNoReadForAnotherAccount() {
  expect(sharedFilesReadsFor).not.toContain(ANOTHER_ACCOUNT_ID);
}

afterEach(() => {
  fileLookup.held = null;
  staleFirstRead.held = null;
  cleanup();
  queryClient.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  sharedFilesReadsFor.length = 0;
  resetPageAccountForTests();
  resetShellAccountExitForTests();
});

test('a desktop window starts at the file named by a document notice', async () => {
  await desktopWindow({ startTarget: NOTICE });
  await expectSharedFileOpen();
});

test('an open desktop window follows a document notice to the shared file', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' });
  await opened.shownAt('/this-device/');
  opened.bridge.sendTarget(NOTICE);
  await expectSharedFileOpen();
});

test('a desktop window showing another file of the brain follows a document notice to the shared file', async () => {
  const opened = await desktopWindow({ startAddress: pagePath(OTHER_FILE) });
  await expectSharedFileShown();
  await expectCurrentSharedFile(OTHER_FILE);

  opened.bridge.sendTarget(NOTICE);

  await expectSharedFileOpen();
});

test('a document notice for the brain that the window shows opens its file in place, also through the router that a delivery watches', async () => {
  const opened = await desktopWindow({ startAddress: pagePath(OTHER_FILE) });
  await expectSharedFileShown();
  await expectCurrentSharedFile(OTHER_FILE);
  const watched = () =>
    new Proxy(opened.router, {
      get(shown, property) {
        const value: unknown = Reflect.get(shown, property, shown);
        return typeof value === 'function' ? value.bind(shown) : value;
      },
    });
  const file = {
    ...(sharedFileTarget(pagePath(FILE)) ?? assert.fail('the file path names a shared file')),
    name: FILE.title,
    focus: 'heading',
  } as const;

  const opening = openSharedFile(watched(), file);

  expect(openSharedFile(watched(), file)).toBe(opening);
  await opening;
  await expectSharedFileOpen();
});

test('a document notice whose file lookup ends after the window accepted a later navigation gives way to it', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' });
  await opened.shownAt('/this-device/');
  const lookup = Promise.withResolvers<void>();
  fileLookup.held = lookup.promise;
  const reads = sharedFilesReadsFor.length;
  const going = goToWindowTarget(opened.router, NOTICE);
  await expect.poll(() => sharedFilesReadsFor.length).toBeGreaterThan(reads);

  takePlaceInNavigationOrder(opened.router);
  lookup.resolve();
  await going;

  expect(opened.router.state.location.href).toBe('/this-device/');
});

test('a document notice whose file lookup ends after a later navigation leaves the other file of its brain shown', async () => {
  const opened = await desktopWindow({ startAddress: pagePath(OTHER_FILE) });
  await expectSharedFileShown();
  await expectCurrentSharedFile(OTHER_FILE);
  const lookup = Promise.withResolvers<void>();
  fileLookup.held = lookup.promise;
  const reads = sharedFilesReadsFor.length;
  const going = goToWindowTarget(opened.router, NOTICE);
  await expect.poll(() => sharedFilesReadsFor.length).toBeGreaterThan(reads);

  takePlaceInNavigationOrder(opened.router);
  lookup.resolve();
  await going;

  expect(opened.router.state.location.pathname).toBe(pagePath(OTHER_FILE));
});

test('of two document notices sent while the shared files are read, the later one opens its file', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' });
  await opened.shownAt('/this-device/');
  const lookup = Promise.withResolvers<void>();
  fileLookup.held = lookup.promise;
  const earlierNotice = WindowTargetSchema.parse({
    ...NOTICE,
    subject: { kind: 'document', id: OTHER_FILE.id },
  });
  const reads = sharedFilesReadsFor.length;

  const earlier = goToWindowTarget(opened.router, earlierNotice);
  const going = goToWindowTarget(opened.router, NOTICE);
  await expect.poll(() => sharedFilesReadsFor.length).toBeGreaterThan(reads);
  lookup.resolve();
  await Promise.all([earlier, going]);

  await expectSharedFileOpen();
});

test('a document notice still opens its file when the address of the shown page is replaced during the lookup', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' });
  await opened.shownAt('/this-device/');
  const lookup = Promise.withResolvers<void>();
  fileLookup.held = lookup.promise;
  const reads = sharedFilesReadsFor.length;
  const going = goToWindowTarget(opened.router, NOTICE);
  await expect.poll(() => sharedFilesReadsFor.length).toBeGreaterThan(reads);

  await opened.router.navigate({ to: '/this-device', hash: 'replaced', replace: true });
  lookup.resolve();
  await going;

  await expectSharedFileOpen();
});

test('a document notice whose file lookup ends after the reader went Back leaves the page that Back shows', async () => {
  const opened = await desktopWindow({ startAddress: pagePath(OTHER_FILE) });
  await expectSharedFileShown();
  await opened.router.navigate({ href: '/this-device/' });
  await opened.shownAt('/this-device/');
  const lookup = Promise.withResolvers<void>();
  fileLookup.held = lookup.promise;
  const reads = sharedFilesReadsFor.length;
  const going = goToWindowTarget(opened.router, NOTICE);
  await expect.poll(() => sharedFilesReadsFor.length).toBeGreaterThan(reads);

  opened.router.history.back();
  await expect.poll(() => opened.router.state.location.pathname).toBe(pagePath(OTHER_FILE));
  lookup.resolve();
  await going;

  expect(opened.router.state.location.pathname).toBe(pagePath(OTHER_FILE));
});

test('a document notice for a file no longer shared leaves a navigation in progress in its place in the order', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' }, [OTHER_FILE]);
  await opened.shownAt('/this-device/');
  const earlier = takePlaceInNavigationOrder(opened.router);

  await goToWindowTarget(opened.router, NOTICE);

  expect(earlier.superseded()).toBe(false);
  expect(opened.router.state.location.href).toBe('/this-device/');
});

test('a document notice leaves the window where it is, without failing, while the Shared with you list answers 503', async () => {
  const opened = await desktopWindow(
    { startAddress: '/this-device/' },
    [OTHER_FILE, FILE],
    'unavailable',
  );
  await opened.shownAt('/this-device/');

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());

  await expect(goToWindowTarget(opened.router, NOTICE)).resolves.toBe(false);

  expect(opened.router.state.location.href).toBe('/this-device/');
  expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
    expect.objectContaining({
      event: 'shared-document-notice-unavailable',
      read: 'shared-documents',
      status: 503,
    }),
  );
});

test('a document notice opens its file from the first page of shared documents, even when a later page cannot be read', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' }, [FILE], 'later-page-fails');
  await opened.shownAt('/this-device/');
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  await goToWindowTarget(opened.router, NOTICE);

  await expectSharedFileShown();
});

test('a document notice reads the shared documents afresh instead of waiting on an older sidebar read that predates the share', async () => {
  const sidebarRead = Promise.withResolvers<void>();
  staleFirstRead.held = sidebarRead.promise;
  onTestFinished(() => sidebarRead.resolve());
  const opened = await desktopWindow(
    { startAddress: '/this-device/' },
    [OTHER_FILE, FILE],
    'first-read-stale',
  );
  await opened.shownAt('/this-device/');
  await expect.poll(() => sharedFilesReadsFor.length).toBeGreaterThan(0);

  await goToWindowTarget(opened.router, NOTICE);

  await expectSharedFileShown();
});

test('a start notice for a file no longer shared proceeds to normal startup', async () => {
  const opened = await desktopWindow(
    {
      startTarget: NOTICE,
      beforeStart: () => rememberThisComputerAsLastPlace(SETTINGS_API_ACCOUNT.userId),
    },
    [OTHER_FILE],
  );

  await opened.shownAt('/this-device/');
  expect(opened.router.state.location.hash).toBe('');
});

test('a notice for a file no longer shared leaves an open desktop window in place', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' }, [OTHER_FILE]);
  await opened.shownAt('/this-device/');

  await goToWindowTarget(opened.router, NOTICE);

  expect(opened.router.state.location.href).toBe('/this-device/');
});

test('a start notice for another account proceeds to normal startup without reading its shares', async () => {
  const opened = await desktopWindow({
    startTarget: ANOTHER_ACCOUNT_NOTICE,
    beforeStart: () => rememberThisComputerAsLastPlace(SETTINGS_API_ACCOUNT.userId),
  });

  await opened.shownAt('/this-device/');
  expect(opened.router.state.location.hash).toBe('');
  expectNoReadForAnotherAccount();
});

test('a notice for another account leaves an open desktop window in place without reading its shares', async () => {
  const opened = await desktopWindow({ startAddress: '/this-device/' });
  await opened.shownAt('/this-device/');

  await goToWindowTarget(opened.router, ANOTHER_ACCOUNT_NOTICE);

  expect(opened.router.state.location.href).toBe('/this-device/');
  expectNoReadForAnotherAccount();
});
