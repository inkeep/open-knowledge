import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';
import {
  brainCapabilities,
  documentCapabilities,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import type {
  SignInAnswer,
  WindowTarget,
  WindowView,
} from '@inkeep/openknowledge-core/shell-bridge';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { REPEAT_ANCHOR_NAV_EVENT } from '@/editor/anchor-navigation-event';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadHandle,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { currentRoute, pushRoute, subscribeRoute } from '@/lib/app-route';
import { getBrainScope } from '@/lib/brain-scope';
import { accountSignInHref, registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import {
  isManagedHashHistoryState,
  readManagedHashHistoryEntry,
  replaceHashWithoutNavigation,
} from '@/lib/doc-hash';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { type PaneVisibilityRequest, paneVisibilityStore } from '@/lib/pane-visibility-store';
import {
  discardPendingBrain,
  markPendingBrainReady,
  notePendingWriting,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { forgetBrainEntryAnswers } from '../brain-entry';
import {
  openBrainSettingsFor,
  switchToBrain,
  switchToWorkspace,
  takePlaceInNavigationOrder,
} from '../brain-switch';
import { noteFileState, presentedBrainAccessAt } from '../file-access';
import { noteNavigationStayed } from '../navigation-stays';
import { signedInSessionQueryOptions } from '../shell-data';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { settledWindowTarget } from './settled-window-target';
import { desktopWindowRouter } from './window-router';
import { goToWindowTarget } from './window-targets';

const WIKI = '/acme/wiki/';
const LAUNCH = '/acme/team-plans/~/plans/launch.md';

function pageAt(path: string): WindowTarget {
  return { kind: 'cloud-page', server: DESKTOP_CLOUD_SERVER, path };
}

function readsWithoutWaiting(): void {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 0 } });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
}

function signedIn(endpoint: LocalEndpointStandIn): void {
  answerDesktopAccount(endpoint, () => true);
  for (const operation of [
    'workspaces.brains.get',
    'brains.documents.lookup',
    'me.invitations.list',
    'me.joinableWorkspaces.list',
  ] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
}

function admittedToWiki(
  answer: (request: Request) => Response = () => Response.json(WIKI_BRAIN),
): (endpoint: LocalEndpointStandIn) => void {
  return (endpoint) => {
    signedIn(endpoint);
    endpoint.answerCloud('workspaces.brains.get', answer);
    for (const operation of ['me.brains.markOpened', 'brains.server.get', 'brains.list'] as const)
      endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
    endpoint.answerLocal('cloudRelease.get', () => endpoint.stateAnswer('cloud_unreachable'));
  };
}

function signedOut(endpoint: LocalEndpointStandIn): void {
  answerDesktopAccount(endpoint, () => false);
}

function noSuchBrain(): Response {
  const { body, headers, status } = publicApiErrorEnvelope('NOT_FOUND', 'Not found');
  return new Response(body, { status, headers });
}

const SHARED_LAUNCH = {
  kind: 'document',
  id: '22222222-2222-4333-8444-555555555555',
  brainId: '6f0c2a7e-2d5b-4f0e-9a51-2a1b3c4d5e6f',
  path: 'plans/launch.md',
  createdAt: '2026-11-03T14:29:52.642Z',
  updatedAt: '2026-11-03T14:29:52.642Z',
  title: 'Launch',
  documentType: 'markdown',
  size: 12,
  version: '1.1',
  executable: false,
  ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
} satisfies PublicApiOutputs['brains']['documents']['lookup'];

function signedInAnswer(): Response {
  return Response.json({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: SETTINGS_API_ACCOUNT.userId,
    email: SETTINGS_API_ACCOUNT.email,
    saved: true,
  });
}

async function holdAccountRead(window: { endpoint: LocalEndpointStandIn }) {
  const account = Promise.withResolvers<Response>();
  window.endpoint.answerLocal('account.get', () => account.promise);
  await queryClient.invalidateQueries({
    queryKey: signedInSessionQueryOptions().queryKey,
    refetchType: 'none',
  });
  return () => account.resolve(signedInAnswer());
}

function uploadRunning(): CloudUploadHandle {
  const response = Promise.withResolvers<Response>();
  const queue = createCloudUploadQueue({ client: testUploadClient(() => response.promise) });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentDocName: 'notes',
  });
  onTestFinished(async () => {
    upload.cancel();
    response.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  });
  return upload;
}

const WIKI_BRAIN = {
  kind: 'cloud',
  id: '44444444-2222-4333-8444-555555555555',
  workspaceId: '33333333-2222-4333-8444-555555555555',
  name: 'Wiki',
  alias: 'wiki',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
};

const TEAM_PLANS_BRAIN = {
  ...WIKI_BRAIN,
  id: '55555555-2222-4333-8444-555555555555',
  name: 'Team plans',
  alias: 'team-plans',
};

function admitsReader(window: { endpoint: LocalEndpointStandIn }): void {
  window.endpoint.answerCloud('workspaces.brains.get', (request) =>
    new URL(request.url).pathname.endsWith('/team-plans')
      ? Response.json(TEAM_PLANS_BRAIN)
      : window.endpoint.stateAnswer('cloud_unreachable'),
  );
}

function addressShown(): string {
  const { pathname, searchStr, hash } = desktopWindowRouter().state.location;
  return `${pathname}${searchStr}${hash === '' ? '' : `#${hash}`}`;
}

async function openAt(path: string, prepare = signedIn) {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(path),
    prepare,
  });
  await expect.poll(addressShown).toBe(path);
  const { pathname } = new URL(path, DESKTOP_CLOUD_SERVER);
  await window.shownAt(pathname);
  const brainPath = pathname.split('/').slice(0, 3).join('/');
  await expect.poll(() => getBrainScope().brainPath).toBe(brainPath);
  return window;
}

function countRepeatRequests(): () => number {
  let asked = 0;
  const count = () => {
    asked += 1;
  };
  globalThis.addEventListener(REPEAT_ANCHOR_NAV_EVENT, count);
  onTestFinished(() => globalThis.removeEventListener(REPEAT_ANCHOR_NAV_EVENT, count));
  return () => asked;
}

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test.each([
  ['the brain itself', '/acme/team-plans', '/acme/team-plans/'],
  ['a page', LAUNCH, LAUNCH],
  ['a heading of a page', `${LAUNCH}#goals`, `${LAUNCH}#goals`],
  ['a comment thread of a page', `${LAUNCH}?thread=thr_1`, `${LAUNCH}?thread=thr_1`],
  ['a page at its earlier address', '/acme/team-plans#/plans/launch.md', LAUNCH],
  ['a settings page', '/acme/team-plans/~/settings/people', '/acme/team-plans/?settings=people'],
  [
    'a settings page in another letter case',
    '/acme/team-plans/~/Settings/people',
    '/acme/team-plans/?settings=people',
  ],
])(
  'a window showing one brain, handed the web address of %s in another, goes there in place',
  async (_name, path, shown) => {
    const window = await openAt(WIKI);

    window.bridge.sendTarget(pageAt(path));

    await expect.poll(addressShown).toBe(shown);
  },
);

test.each([
  ['the brain itself', WIKI, ''],
  ['another page', '/acme/wiki/~/second', '#/second'],
  ['a heading of the page', '/acme/wiki/~/first#goals', '#/first#goals'],
  ['a comment thread of another page', '/acme/wiki/~/second?thread=thr_1', '#/second?thread=thr_1'],
])(
  'a window handed the web address of %s in the brain it shows takes its open editor there',
  async (_name, path, route) => {
    const window = await openAt('/acme/wiki/~/first');
    const heardByEditor: string[] = [];
    onTestFinished(subscribeRoute(() => heardByEditor.push(currentRoute())));
    const { history } = window.router;
    const entry = history.location.state.__TSR_index;

    window.bridge.sendTarget(pageAt(path));

    await expect.poll(() => heardByEditor).toEqual([route]);
    await expect.poll(addressShown).toBe(path);
    expect(history.location.state.__TSR_index).toBe(entry + 1);
  },
);

test('a window handed the web address of a settings page of the brain it shows opens those settings over the page it had, leaving its editor there', async () => {
  const window = await openAt('/acme/wiki/~/first');
  const heardByEditor: string[] = [];
  onTestFinished(subscribeRoute(() => heardByEditor.push(currentRoute())));

  window.bridge.sendTarget(pageAt('/acme/wiki/~/settings/people'));

  await expect.poll(addressShown).toBe('/acme/wiki/~/first?settings=people');
  expect(heardByEditor).toEqual([]);
});

test('a settings page of the brain a window is leaving, handed over while the next brain is still being checked, opens over the brain it names', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  const teamPlansRead = Promise.withResolvers<void>();
  onTestFinished(() => teamPlansRead.resolve());
  window.endpoint.answerCloud('workspaces.brains.get', async (request) => {
    if (!new URL(request.url).pathname.endsWith('/team-plans')) return Response.json(WIKI_BRAIN);
    await teamPlansRead.promise;
    return Response.json(TEAM_PLANS_BRAIN);
  });
  void window.router.navigate({ href: '/acme/team-plans/' });
  await expect.poll(() => window.router.state.location.pathname).toBe('/acme/team-plans/');
  expect(window.router.state.resolvedLocation?.pathname).not.toBe('/acme/team-plans/');

  window.bridge.sendTarget(pageAt('/acme/wiki/~/settings/people'));

  await expect.poll(addressShown).toBe('/acme/wiki/?settings=people');
  teamPlansRead.resolve();
  await window.shownAt('/acme/wiki/');
  expect(addressShown()).toBe('/acme/wiki/?settings=people');
});

test('a window handed a copied address of a note with settings open shows that note with those settings over it', async () => {
  const opened = await openAt('/acme/wiki/~/first');

  opened.bridge.sendTarget(pageAt('/acme/wiki/~/second?settings=people'));

  await expect.poll(addressShown).toBe('/acme/wiki/~/second?settings=people');
});

test('a window handed the web address of the heading it already shows asks its editor to go to that heading again', async () => {
  const window = await openAt('/acme/wiki/~/first#goals');
  const askedAgain = countRepeatRequests();

  window.bridge.sendTarget(pageAt('/acme/wiki/~/first#goals'));

  await expect.poll(askedAgain).toBe(1);
  expect(addressShown()).toBe('/acme/wiki/~/first#goals');
});

test('a window handed the heading it already shows, with brain settings open over it, closes them and goes to that heading again', async () => {
  const opened = await openAt('/acme/wiki/~/first?settings=people#goals');
  const askedAgain = countRepeatRequests();

  opened.bridge.sendTarget(pageAt('/acme/wiki/~/first#goals'));

  await expect.poll(askedAgain).toBe(1);
  await expect.poll(addressShown).toBe('/acme/wiki/~/first#goals');
});

test('a window handed again the heading and brain settings it already shows goes to that heading again, keeping those settings open in the same history entry', async () => {
  const address = '/acme/wiki/~/first?settings=people#goals';
  const opened = await openAt(address);
  const askedAgain = countRepeatRequests();
  const entry = opened.router.history.location.state.__TSR_index;

  opened.bridge.sendTarget(pageAt(address));

  await expect.poll(askedAgain).toBe(1);
  expect(addressShown()).toBe(address);
  expect(opened.router.history.location.state.__TSR_index).toBe(entry);
});

test('a window handed an equivalent spelling of the heading it already shows goes to that heading again without a new history entry', async () => {
  const window = await openAt('/acme/wiki/~/first#goals');
  const askedAgain = countRepeatRequests();
  const entry = window.router.history.location.state.__TSR_index;

  window.bridge.sendTarget(pageAt('/acme/wiki/~/first#%67oals'));

  await expect.poll(askedAgain).toBe(1);
  expect(addressShown()).toBe('/acme/wiki/~/first#goals');
  expect(window.router.history.location.state.__TSR_index).toBe(entry);
});

test('a window handed a page link after its reader followed links in the editor can still go back through every page', async () => {
  const window = await openAt('/acme/wiki/~/first');
  const { history } = window.router;
  const entry = history.location.state.__TSR_index;

  pushRoute('#/second');
  await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  window.bridge.sendTarget(pageAt('/acme/wiki/~/third'));
  await expect.poll(addressShown).toBe('/acme/wiki/~/third');

  expect(history.location.state.__TSR_index).toBe(entry + 2);
  history.back();
  await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  expect(history.location.state.__TSR_index).toBe(entry + 1);
});

test('a place chosen after a page link, while the link still asks who is signed in, is the place the window shows', async () => {
  const window = await openAt(WIKI);
  const releaseAccount = await holdAccountRead(window);

  const followed = goToWindowTarget(window.router, pageAt(LAUNCH));
  await window.router.navigate({ to: '/this-device' });
  await expect.poll(() => window.router.state.status).toBe('idle');
  const chosen = addressShown();
  expect(chosen).not.toBe(WIKI);
  releaseAccount();
  await followed;

  expect(addressShown()).toBe(chosen);
});

test('a page link that its reader keeps from stopping an upload leaves the panes of the window as they were', async () => {
  const window = await openAt(WIKI);
  const response = Promise.withResolvers<Response>();
  const queue = createCloudUploadQueue({ client: testUploadClient(() => response.promise) });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentDocName: 'notes',
  });
  onTestFinished(async () => {
    upload.cancel();
    response.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  });
  const panes: PaneVisibilityRequest[] = [];
  onTestFinished(paneVisibilityStore.subscribeRequests((request) => panes.push(request)));
  panes.length = 0;

  admitsReader(window);
  window.bridge.sendTarget(pageAt(LAUNCH));
  await userEvent.click(await screen.findByRole('button', { name: 'Keep uploading' }));
  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);

  expect(addressShown()).toBe(WIKI);
  expect(panes).toEqual([]);
});

test('a running window handed the web address of a page whose brain answers that the session ended loads the sign-in page of that address', async () => {
  const window = await openAt(WIKI);
  const navigations = catchPageNavigations();
  window.endpoint.answerCloud('workspaces.brains.get', () =>
    window.endpoint.stateAnswer('signed_out'),
  );

  window.bridge.sendTarget(pageAt(`${LAUNCH}#goals`));

  await expect.poll(() => navigations.length).toBe(1);
  const { pathname, searchParams } = new URL(navigations[0]?.url ?? '');
  expect(pathname).toBe('/cloud_page');
  expect(Object.fromEntries(searchParams)).toEqual({
    server: DESKTOP_CLOUD_SERVER,
    path: `${LAUNCH}#goals`,
  });
});

test('a window opened for the web address of a file shared with its reader asks about that file once', async () => {
  readsWithoutWaiting();
  let asked = 0;
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(LAUNCH),
    prepare: (endpoint) => {
      signedIn(endpoint);
      endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
      endpoint.answerCloud('brains.documents.lookup', () => {
        asked += 1;
        return SHARED_LAUNCH;
      });
    },
  });

  await expect.poll(addressShown).toBe(LAUNCH);
  await expect.poll(() => getBrainScope().brainPath).toBe('/acme/team-plans');
  await expect.poll(() => presentedBrainAccessAt('/acme/team-plans')?.kind).toBe('file');
  expect(screen.queryByRole('heading', { name: "This page isn't available" })).toBeNull();
  expect(screen.queryByRole('heading', { name: "Couldn't open this brain" })).toBeNull();
  expect(asked).toBe(1);
});

function shownBrainPaths(window: {
  bridge: { requests: { reports: readonly { view: WindowView }[] } };
}) {
  return window.bridge.requests.reports.flatMap(({ view }) =>
    view.kind === 'other' && view.showsBrainAt !== undefined ? [view.showsBrainAt.path] : [],
  );
}

test('a window opened for the web address of a file shared with its reader waits at that brain while the file opens, and tells main that it shows the brain once the file shows', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(LAUNCH),
    prepare: (endpoint) => {
      signedIn(endpoint);
      endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
      endpoint.answerCloud('brains.documents.lookup', () => SHARED_LAUNCH);
      vi.stubGlobal('WebSocket', endpoint.inputs.relaySocket);
      onTestFinished(() => vi.unstubAllGlobals());
      endpoint.answerRelay((relay) => relay.join());
    },
  });

  await expect.poll(() => document.title).toBe(`launch · ${PRODUCT_NAME}`);
  await expect
    .poll(() => {
      const view = window.bridge.requests.reports.at(-1)?.view;
      return view?.kind === 'other' ? view.waitsForBrain?.path : undefined;
    })
    .toBe('/acme/team-plans');
  expect(shownBrainPaths(window)).toEqual([]);

  act(() => noteFileState('/acme/team-plans', 'shown'));

  await expect.poll(() => shownBrainPaths(window)).toEqual(['/acme/team-plans']);
});

test('a window opened for the web address of a file whose lookup refuses never tells main that it shows that brain', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(LAUNCH),
    prepare: (endpoint) => {
      signedIn(endpoint);
      endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
      endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
    },
  });

  expect(await screen.findByRole('heading', { name: "This page isn't available" })).toBeTruthy();
  await expect.poll(() => window.bridge.requests.reports.at(-1)?.view.kind).toBe('other');
  expect(shownBrainPaths(window)).toEqual([]);
});

test('a window handed the web address of another page of the brain it shows pushes that page as an entry the editor already manages', async () => {
  const window = await openAt('/acme/wiki/~/first');
  replaceHashWithoutNavigation(currentRoute(), 'preview');
  const actions: string[] = [];
  onTestFinished(window.router.history.subscribe(({ action }) => actions.push(action.type)));

  window.bridge.sendTarget(pageAt('/acme/wiki/~/second'));

  await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  expect(actions).toEqual(['PUSH']);
  expect(isManagedHashHistoryState(globalThis.window.history.state)).toBe(true);
  expect(readManagedHashHistoryEntry(globalThis.window.history.state)).toBeNull();
});

test('a window handed the web address of a file request of the brain it shows tells its editor', async () => {
  const window = await openAt('/acme/wiki/~/first');
  const heardByEditor: string[] = [];
  onTestFinished(subscribeRoute(() => heardByEditor.push(currentRoute())));

  window.bridge.sendTarget(pageAt('/acme/wiki#upload-request=req_1'));

  await expect.poll(() => heardByEditor).toEqual(['#upload-request=req_1']);
});

test('a window report made after the window handled a link names that link', async () => {
  const window = await openAt(WIKI);
  const handed = window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(addressShown).toBe(LAUNCH);

  const before = window.bridge.requests.reports.length;
  await window.router.navigate({ href: '/this-device/' });

  await expect
    .poll(() => window.bridge.requests.reports.slice(before).at(-1)?.settled)
    .toBe(handed);
});

test('a window that follows a link to another page of the brain it shows tells main that it settled that link', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  await expect
    .poll(() => window.bridge.requests.reports.at(-1)?.view)
    .toMatchObject({ kind: 'brain', name: 'Wiki', path: '/acme/wiki' });
  const shownBefore = window.bridge.requests.reports.at(-1)?.view;

  const handed = window.bridge.sendTarget(pageAt('/acme/wiki/~/second'));

  await expect.poll(() => window.bridge.requests.reports.at(-1)?.settled).toBe(handed);
  expect(window.bridge.requests.reports.at(-1)?.view).toEqual(shownBefore);
  expect(addressShown()).toBe('/acme/wiki/~/second');
  expect(window.bridge.requests.pages).toHaveLength(window.bridge.requests.reports.length);
  expect(new Set(window.bridge.requests.pages).size).toBe(1);
});

test('a window whose reader goes to Settings while a page link asks who is signed in tells main that it did not follow the link', async () => {
  const window = await openAt(WIKI);
  const releaseAccount = await holdAccountRead(window);

  window.bridge.sendTarget(pageAt(LAUNCH));
  const leaving = window.router.navigate({ href: '/acme/wiki/~/settings/people' });
  releaseAccount();
  await leaving;

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(addressShown()).toBe('/acme/wiki/?settings=people');
});

test('a window whose reader stays on the page a page link would leave tells main that it did not follow the link', async () => {
  const window = await openAt(WIKI);
  const blocked = Promise.withResolvers<void>();
  const unblock = window.router.history.block({
    blockerFn: () => {
      blocked.resolve();
      return true;
    },
  });
  onTestFinished(unblock);
  const panes: PaneVisibilityRequest[] = [];
  onTestFinished(paneVisibilityStore.subscribeRequests((request) => panes.push(request)));
  panes.length = 0;

  window.bridge.sendTarget(pageAt(LAUNCH));
  await blocked.promise;
  noteNavigationStayed();

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(addressShown()).toBe(WIKI);
  expect(panes).toEqual([]);
});

test('a reader who stays on the page one link would leave refuses that link, and not a second link still asking who is signed in', async () => {
  const window = await openAt(WIKI);
  let held = 0;
  const unblock = window.router.history.block({
    blockerFn: () => {
      held += 1;
      return true;
    },
  });
  onTestFinished(unblock);
  window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(() => held).toBe(1);
  const account = Promise.withResolvers<Response>();
  let asked = 0;
  window.endpoint.answerLocal('account.get', () => {
    asked += 1;
    return account.promise;
  });
  await queryClient.invalidateQueries({
    queryKey: signedInSessionQueryOptions().queryKey,
    refetchType: 'none',
  });
  const second = window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(() => asked).toBe(1);

  noteNavigationStayed();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.bridge.requests.refusedDeliveries).toEqual([]);

  account.resolve(signedInAnswer());
  await expect.poll(() => held).toBe(2);
  noteNavigationStayed();

  await expect.poll(() => window.bridge.requests.refusedDeliveries).toEqual([second]);
  expect(addressShown()).toBe(WIKI);
});

test('Back pressed while a page link asks who is signed in, on a page still loading, is where the window goes', async () => {
  const window = await openAt('/acme/wiki/~/first');
  const brainRead = Promise.withResolvers<void>();
  window.endpoint.answerCloud('workspaces.brains.get', async () => {
    await brainRead.promise;
    return window.endpoint.stateAnswer('cloud_unreachable');
  });
  onTestFinished(() => brainRead.resolve());
  void window.router.navigate({ href: '/acme/team-plans/' });
  await expect.poll(() => window.router.state.location.pathname).toBe('/acme/team-plans/');
  expect(window.router.state.resolvedLocation?.pathname).not.toBe('/acme/team-plans/');
  const account = Promise.withResolvers<Response>();
  const asked = { count: 0 };
  window.endpoint.answerLocal('account.get', () => {
    asked.count += 1;
    return account.promise;
  });
  const queryKey = signedInSessionQueryOptions().queryKey;
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey, refetchType: 'none' });

  const followed = goToWindowTarget(window.router, pageAt('/acme/wiki/~/third'));
  await expect.poll(() => asked.count).toBeGreaterThan(0);
  window.router.history.back();
  await expect.poll(addressShown).toBe('/acme/wiki/~/first');
  account.resolve(signedInAnswer());
  brainRead.resolve();
  await followed;

  expect(addressShown()).toBe('/acme/wiki/~/first');
});

test('a rejected Back leaves a pending link to the current brain eligible', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  await window.router.navigate({ href: '/acme/wiki/~/second' });
  await window.shownAt('/acme/wiki/~/second');
  const releaseAccount = await holdAccountRead(window);
  let rejected = false;
  let reported = false;
  const stop = window.router.history.subscribe(({ action }) => {
    if (action.type === 'BACK') reported = true;
  });
  const unblock = window.router.history.block({
    blockerFn: ({ action }) => {
      rejected = action === 'BACK';
      return rejected;
    },
  });
  const following = goToWindowTarget(window.router, pageAt('/acme/wiki/~/third'));
  const joined = Promise.allSettled([following]);
  try {
    globalThis.window.history.back();
    await expect.poll(() => rejected && reported).toBe(true);
    await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  } finally {
    stop();
    unblock();
    releaseAccount();
    await joined;
  }
  expect(await following).toBe(true);
  expect(addressShown()).toBe('/acme/wiki/~/third');
});

test('a heading chosen in the editor while a page link asks who is signed in is where the window stays', async () => {
  const window = await openAt('/acme/wiki/~/first');
  const releaseAccount = await holdAccountRead(window);

  const followed = goToWindowTarget(window.router, pageAt(LAUNCH));
  pushRoute('#/first#goals');
  await expect.poll(addressShown).toBe('/acme/wiki/~/first#goals');
  releaseAccount();
  await followed;

  expect(addressShown()).toBe('/acme/wiki/~/first#goals');
});

test('a page link to a brain that refuses the reader keeps the uploads of the open brain running', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());

  window.bridge.sendTarget(pageAt(LAUNCH));

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(screen.queryByRole('button', { name: 'Switch and stop uploads' })).toBeNull();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
  expect(await screen.findByRole('dialog', { name: "Couldn't open team-plans" })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Refresh list' })).toBeNull();
});

test('a window reports a page link settled only after main answers that the window did not follow it', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  const answer = window.bridge.holdRefusals();
  onTestFinished(answer);

  const handed = window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(() => window.bridge.requests.refusedDeliveries).toEqual([handed]);
  expect(settledWindowTarget()).toBeLessThan(handed);
  expect(window.bridge.requests.reports.some(({ settled }) => settled === handed)).toBe(false);

  answer();

  await expect.poll(() => window.bridge.requests.reports.at(-1)?.settled).toBe(handed);
});

test('a window tells main that it did not follow a page link before it reports that link settled', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());

  const handed = window.bridge.sendTarget(pageAt(LAUNCH));

  await expect.poll(() => window.bridge.requests.reports.at(-1)?.settled).toBe(handed);
  expect(window.bridge.requests.refusedDeliveries).toEqual([handed]);
  expect(window.bridge.requests.refusedAfterSettled).toEqual([]);
});

test('a page link to a brain that the reader cannot reach while offline keeps the uploads of the open brain running', async () => {
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => connection.mockRestore());
  const window = await openAt(WIKI);
  uploadRunning();
  window.endpoint.answerCloud('workspaces.brains.get', () => {
    throw new TypeError('Failed to fetch');
  });

  window.bridge.sendTarget(pageAt(LAUNCH));

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(screen.queryByRole('button', { name: 'Switch and stop uploads' })).toBeNull();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
  expect(await screen.findByText(exactTextContent("Couldn't open team-plans"))).toBeTruthy();
});

test('Try again on a page link announces the failure of the new attempt once, in its new notice', async () => {
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => connection.mockRestore());
  const window = await openAt(WIKI);
  uploadRunning();
  let retried = false;
  const answer = () => {
    if (retried) return noSuchBrain();
    throw new TypeError('Failed to fetch');
  };
  window.endpoint.answerCloud('workspaces.brains.get', answer);
  window.endpoint.answerCloud('brains.documents.lookup', answer);
  window.bridge.sendTarget(pageAt(LAUNCH));
  await screen.findByText(exactTextContent("Couldn't open team-plans"));
  const noteRetry = () => {
    retried = true;
  };
  document.addEventListener('click', noteRetry, { capture: true, once: true });
  onTestFinished(() => document.removeEventListener('click', noteRetry, { capture: true }));

  const retry = await screen.findByRole('button', { name: 'Try again' });
  act(() => retry.focus());
  await userEvent.click(retry);

  expect(
    await screen.findByText('You may no longer have access to it, or it was moved or deleted.'),
  ).toBeTruthy();
  const status = document.querySelector('[data-slot="shell-switch-status"]');
  expect(status).not.toBeNull();
  expect(status?.textContent).not.toContain("Couldn't open");
});

test('a page link whose destination answer went stale while the upload question was open checks the destination again before it stops the uploads', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  forgetBrainEntryAnswers();

  await userEvent.click(leave);

  expect(await screen.findByText(exactTextContent("Couldn't open team-plans"))).toBeTruthy();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
});

test('a page link refused while uploads ran does not hand that refusal to a later link once the uploads end', async () => {
  const window = await openAt(WIKI);
  const upload = uploadRunning();
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  upload.cancel();
  await expect.poll(hasPendingCloudUploads).toBe(false);
  admitsReaderAfter(window, Promise.resolve());

  window.bridge.sendTarget(pageAt(LAUNCH));

  await expect.poll(addressShown).toBe(LAUNCH);
  await expect.poll(() => presentedBrainAccessAt('/acme/team-plans')?.kind).toBe('member');
});

test('a page link by another name of the open brain stays in that brain without the upload question', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  await expect.poll(() => presentedBrainAccessAt('/acme/wiki')?.kind).toBe('member');
  uploadRunning();

  window.bridge.sendTarget(pageAt('/acme/team-wiki/~/second'));

  await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  expect(screen.queryByRole('button', { name: 'Switch and stop uploads' })).toBeNull();
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a page link by the current name of the open brain, whose old name the window still shows and still names that brain, stays at the old name without the upload question', async () => {
  const window = await openAt(
    '/acme/wiki/~/first',
    admittedToWiki(() => Response.json({ ...WIKI_BRAIN, alias: 'team-wiki' })),
  );
  await expect.poll(() => presentedBrainAccessAt('/acme/wiki')?.kind).toBe('member');
  uploadRunning();

  const handed = window.bridge.sendTarget(pageAt('/acme/team-wiki/~/second'));

  await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  expect(screen.queryByRole('button', { name: 'Switch and stop uploads' })).toBeNull();
  expect(hasPendingCloudUploads()).toBe(true);
  await expect.poll(() => window.bridge.requests.reports.at(-1)?.settled).toBe(handed);
  expect(window.bridge.requests.targetsNotFollowed).toBe(0);
});

test('a page link by the current name of the open brain, whose old name another brain took, asks about uploads before it leaves the old name', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  await expect.poll(() => presentedBrainAccessAt('/acme/wiki')?.kind).toBe('member');
  uploadRunning();
  window.endpoint.answerCloud('workspaces.brains.get', (request) =>
    Response.json(
      new URL(request.url).pathname.endsWith('/team-wiki')
        ? { ...WIKI_BRAIN, alias: 'team-wiki' }
        : { ...TEAM_PLANS_BRAIN, alias: 'wiki', name: 'New wiki' },
    ),
  );

  window.bridge.sendTarget(pageAt('/acme/team-wiki/~/second'));

  expect(await screen.findByRole('button', { name: 'Switch and stop uploads' })).toBeTruthy();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe('/acme/wiki/~/first');
});

test('a page link by the current name of the open brain, whose answer goes stale while the window looks up the old name, checks again and stays at the old name without the upload question', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  await expect.poll(() => presentedBrainAccessAt('/acme/wiki')?.kind).toBe('member');
  uploadRunning();
  const firstLookup = Promise.withResolvers<void>();
  let oldNameReads = 0;
  window.endpoint.answerCloud('workspaces.brains.get', async (request) => {
    if (new URL(request.url).pathname.endsWith('/wiki')) {
      oldNameReads += 1;
      if (oldNameReads === 1) await firstLookup.promise;
    }
    return Response.json({ ...WIKI_BRAIN, alias: 'team-wiki' });
  });

  window.bridge.sendTarget(pageAt('/acme/team-wiki/~/second'));
  await expect.poll(() => oldNameReads).toBe(1);
  forgetBrainEntryAnswers();
  firstLookup.resolve();

  await expect.poll(addressShown).toBe('/acme/wiki/~/second');
  expect(screen.queryByRole('button', { name: 'Switch and stop uploads' })).toBeNull();
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a page link by the current name of the open brain, whose old name another brain takes while the window looks it up, asks about uploads before it leaves the old name', async () => {
  const window = await openAt('/acme/wiki/~/first', admittedToWiki());
  await expect.poll(() => presentedBrainAccessAt('/acme/wiki')?.kind).toBe('member');
  uploadRunning();
  const firstLookup = Promise.withResolvers<void>();
  let oldNameReads = 0;
  window.endpoint.answerCloud('workspaces.brains.get', async (request) => {
    if (!new URL(request.url).pathname.endsWith('/wiki'))
      return Response.json({ ...WIKI_BRAIN, alias: 'team-wiki' });
    oldNameReads += 1;
    if (oldNameReads > 1)
      return Response.json({ ...TEAM_PLANS_BRAIN, alias: 'wiki', name: 'New wiki' });
    await firstLookup.promise;
    return Response.json({ ...WIKI_BRAIN, alias: 'wiki' });
  });

  window.bridge.sendTarget(pageAt('/acme/team-wiki/~/second'));
  await expect.poll(() => oldNameReads).toBe(1);
  forgetBrainEntryAnswers();
  firstLookup.resolve();

  expect(await screen.findByRole('button', { name: 'Switch and stop uploads' })).toBeTruthy();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe('/acme/wiki/~/first');
});

test('a page link whose destination refuses the reader while the open brain saves its drafts keeps the source page and its uploads', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const saved = Promise.withResolvers<void>();
  let saving = false;
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        saving = true;
        return saved.promise;
      },
      resume: () => {},
    }),
  );

  await userEvent.click(leave);
  await expect.poll(() => saving).toBe(true);
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  forgetBrainEntryAnswers();
  saved.resolve();

  expect(await screen.findByText(exactTextContent("Couldn't open team-plans"))).toBeTruthy();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
});

test('a page link whose destination check after the draft save goes stale too checks again before it stops the uploads', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const saved = Promise.withResolvers<void>();
  let saving = false;
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        saving = true;
        return saved.promise;
      },
      resume: () => {},
    }),
  );
  await userEvent.click(leave);
  await expect.poll(() => saving).toBe(true);
  const recheck = Promise.withResolvers<void>();
  let destinationReads = 0;
  window.endpoint.answerCloud('workspaces.brains.get', async (request) => {
    if (!new URL(request.url).pathname.endsWith('/team-plans'))
      return window.endpoint.stateAnswer('cloud_unreachable');
    destinationReads += 1;
    if (destinationReads > 1) return noSuchBrain();
    await recheck.promise;
    return Response.json(TEAM_PLANS_BRAIN);
  });
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  forgetBrainEntryAnswers();
  saved.resolve();

  await expect.poll(() => destinationReads).toBe(1);
  forgetBrainEntryAnswers();
  recheck.resolve();

  expect(await screen.findByText(exactTextContent("Couldn't open team-plans"))).toBeTruthy();
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
});

async function agreeToStopUploadsThenStay(window: Awaited<ReturnType<typeof openAt>>) {
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const blocked = Promise.withResolvers<void>();
  const unblock = window.router.history.block({
    blockerFn: () => {
      blocked.resolve();
      return true;
    },
  });
  onTestFinished(unblock);
  await userEvent.click(leave);
  await blocked.promise;
  noteNavigationStayed();
  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  return unblock;
}

function holdDepartures(window: Awaited<ReturnType<typeof openAt>>) {
  const held = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  const unblock = window.router.history.block({
    blockerFn: ({ nextLocation }) => {
      if (nextLocation.pathname.startsWith('/acme/wiki/')) return false;
      held.resolve();
      return answer.promise;
    },
  });
  onTestFinished(() => {
    answer.resolve(true);
    unblock();
  });
  return {
    held: held.promise,
    leave: () => answer.resolve(false),
    stay: () => {
      answer.resolve(true);
      noteNavigationStayed();
    },
  };
}

test('a page in the open brain opened while a page link waits to leave it keeps the uploads running', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;

  await window.router.navigate({ href: '/acme/wiki/~/second' });
  noteNavigationStayed();

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a page link whose destination answer goes stale while the writing guard waits checks again before it leaves, and keeps the source page and its uploads when refused', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  forgetBrainEntryAnswers();

  departure.leave();

  expect(await screen.findByText(exactTextContent("Couldn't open team-plans"))).toBeTruthy();
  expect(addressShown()).toBe(WIKI);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a page link to a third brain chosen while the first link checks its destination again is not held or refused by that older check', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;
  const recheck = Promise.withResolvers<void>();
  const recheckAnswered = Promise.withResolvers<void>();
  let rechecks = 0;
  window.endpoint.answerCloud('workspaces.brains.get', async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('/research'))
      return Response.json({
        ...WIKI_BRAIN,
        id: '66666666-2222-4333-8444-666666666666',
        name: 'Research',
        alias: 'research',
      });
    if (!pathname.endsWith('/team-plans')) return window.endpoint.stateAnswer('cloud_unreachable');
    rechecks += 1;
    await recheck.promise;
    queueMicrotask(recheckAnswered.resolve);
    return Response.json(TEAM_PLANS_BRAIN);
  });
  forgetBrainEntryAnswers();
  departure.leave();
  await expect.poll(() => rechecks).toBe(1);

  const second = window.bridge.sendTarget(pageAt('/acme/research/~/notes'));
  const leaveForSecond = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  recheck.resolve();
  await recheckAnswered.promise;
  expect(window.bridge.requests.refusedDeliveries).toEqual([]);
  await userEvent.click(leaveForSecond);

  await expect.poll(addressShown).toBe('/acme/research/~/notes');
  await expect
    .poll(() => window.bridge.requests.reports.some(({ settled }) => (settled ?? 0) >= second))
    .toBe(true);
  expect(addressShown()).toBe('/acme/research/~/notes');
  expect(window.bridge.requests.targetsNotFollowed).toBe(0);
});

test('a page link that a newer link took over from while it waited to leave does not leave the brain or stop the uploads', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;

  takePlaceInNavigationOrder(window.router);
  departure.leave();
  await window.router.navigate({ href: '/acme/wiki/~/second' });

  expect(addressShown()).toBe('/acme/wiki/~/second');
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a page link that a newer link took over from settles once its own page change is cancelled, also when the newer link goes nowhere', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  const handed = window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;

  takePlaceInNavigationOrder(window.router);
  departure.leave();

  await expect.poll(() => window.bridge.requests.refusedDeliveries).toEqual([handed]);
  expect(addressShown()).toBe(WIKI);
  expect(hasPendingCloudUploads()).toBe(true);

  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  vi.setSystemTime(Date.now() + 11_000);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  void window.router.navigate({ href: LAUNCH });

  await expect.poll(() => presentedBrainAccessAt('/acme/team-plans')?.kind).toBe('none');
});

test('a page link that a newer link takes over from during its access recheck settles too, also when the newer link goes nowhere', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  const handed = window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;
  const recheck = Promise.withResolvers<void>();
  let rechecks = 0;
  window.endpoint.answerCloud('workspaces.brains.get', async () => {
    rechecks += 1;
    await recheck.promise;
    return Response.json(TEAM_PLANS_BRAIN);
  });
  forgetBrainEntryAnswers();
  departure.leave();
  await expect.poll(() => rechecks).toBe(1);

  takePlaceInNavigationOrder(window.router);
  recheck.resolve();

  await expect.poll(() => window.bridge.requests.refusedDeliveries).toEqual([handed]);
  expect(addressShown()).toBe(WIKI);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a switch whose access recheck refuses the reader ends when its own page change is refused', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  const switching = switchToBrain(window.router, {
    workspace: 'acme',
    brain: 'team-plans',
    name: 'Team plans',
    focus: 'stay',
    hash: '/plans/launch',
    checksBeforeLeaving: true,
  });
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  const departure = holdDepartures(window);
  await userEvent.click(leave);
  await departure.held;
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  forgetBrainEntryAnswers();

  departure.leave();
  await switching;

  expect(addressShown()).toBe(WIKI);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('a page link to a settings page of another brain leaves the state of the source entry behind', async () => {
  const window = await openAt(WIKI);
  const { history } = window.router;
  history.replace(history.location.href, { ...history.location.state, ofTheSourceEntry: true });
  expect(history.location.state).toHaveProperty('ofTheSourceEntry', true);

  window.bridge.sendTarget(pageAt('/acme/team-plans/~/settings/people'));

  await expect.poll(addressShown).toBe('/acme/team-plans/?settings=people');
  expect(history.location.state).not.toHaveProperty('ofTheSourceEntry');
});

test('Stay on a switch to the workspace after agreeing to stop uploads keeps the uploads running', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  const departure = holdDepartures(window);

  void switchToWorkspace(window.router, {
    workspace: 'acme',
    name: 'Acme',
    landing: async () => null,
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Switch and stop uploads' }));
  await departure.held;
  departure.stay();
  await window.router.navigate({ href: '/acme/wiki/~/second' });

  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe('/acme/wiki/~/second');
});

test('a page link whose destination answer never stays current gives up after three reads and keeps the source page and its uploads', async () => {
  const window = await openAt(WIKI);
  uploadRunning();
  let destinationReads = 0;
  window.endpoint.answerCloud('workspaces.brains.get', (request) => {
    if (!new URL(request.url).pathname.endsWith('/team-plans'))
      return window.endpoint.stateAnswer('cloud_unreachable');
    destinationReads += 1;
    forgetBrainEntryAnswers();
    return Response.json(TEAM_PLANS_BRAIN);
  });

  window.bridge.sendTarget(pageAt(LAUNCH));

  expect(await screen.findByText(exactTextContent("Couldn't open team-plans"))).toBeTruthy();
  expect(destinationReads).toBe(3);
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
});

test('Stay at the writing question after agreeing to stop uploads for a page link keeps the uploads running', async () => {
  const window = await openAt(WIKI);
  const accountId = SETTINGS_API_ACCOUNT.userId;
  recordAcceptedBrain(accountId, {
    brainId: WIKI_BRAIN.id,
    workspaceId: WIKI_BRAIN.workspaceId,
    workspaceAlias: 'acme',
    alias: 'wiki',
    name: 'Wiki',
    description: '',
    createdAt: 1_000,
    audience: 'team',
  });
  markPendingBrainReady(accountId, WIKI_BRAIN.id);
  notePendingWriting(accountId, WIKI_BRAIN.id);
  onTestFinished(() => discardPendingBrain(accountId, WIKI_BRAIN.id));
  uploadRunning();
  admitsReaderAfter(window, Promise.resolve());
  window.bridge.sendTarget(pageAt(LAUNCH));
  await userEvent.click(await screen.findByRole('button', { name: 'Switch and stop uploads' }));

  await userEvent.click(await screen.findByRole('button', { name: 'Stay' }));

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
});

test('a reader who agrees to stop uploads for a page link and then stays on the page keeps the uploads running', async () => {
  const window = await openAt(WIKI);

  await agreeToStopUploadsThenStay(window);

  expect(hasPendingCloudUploads()).toBe(true);
  expect(addressShown()).toBe(WIKI);
});

test('a page link the reader stays away from leaves no destination answer for a later visit to that page', async () => {
  const window = await openAt(WIKI);
  const unblock = await agreeToStopUploadsThenStay(window);
  unblock();
  window.endpoint.answerCloud('workspaces.brains.get', () => noSuchBrain());
  window.endpoint.answerCloud('brains.documents.lookup', () => noSuchBrain());
  vi.setSystemTime(Date.now() + 11_000);
  onTestFinished(() => {
    vi.useRealTimers();
  });

  void window.router.navigate({ href: LAUNCH });

  await expect.poll(() => presentedBrainAccessAt('/acme/team-plans')?.kind).toBe('none');
});

function admitsReaderAfter(
  window: { endpoint: LocalEndpointStandIn },
  held: Promise<void>,
): { readonly asked: () => number } {
  let asked = 0;
  window.endpoint.answerCloud('workspaces.brains.get', async (request) => {
    if (!new URL(request.url).pathname.endsWith('/team-plans'))
      return window.endpoint.stateAnswer('cloud_unreachable');
    asked += 1;
    await held;
    return Response.json(TEAM_PLANS_BRAIN);
  });
  for (const operation of ['me.brains.markOpened', 'brains.server.get', 'brains.list'] as const)
    window.endpoint.answerCloud(operation, () => window.endpoint.stateAnswer('cloud_unreachable'));
  window.endpoint.answerLocal('cloudRelease.get', () =>
    window.endpoint.stateAnswer('cloud_unreachable'),
  );
  return { asked: () => asked };
}

test('a page link whose destination check outlasts the last upload leaves without asking about uploads', async () => {
  const window = await openAt(WIKI);
  const upload = uploadRunning();
  const brainRead = Promise.withResolvers<void>();
  const destination = admitsReaderAfter(window, brainRead.promise);

  window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(destination.asked).toBe(1);
  upload.cancel();
  await expect.poll(hasPendingCloudUploads).toBe(false);
  brainRead.resolve();

  await expect.poll(addressShown).toBe(LAUNCH);
  expect(screen.queryByRole('button', { name: 'Switch and stop uploads' })).toBeNull();
});

test('a page link overtaken by a settings page before it loads leaves the panes as they were', async () => {
  const window = await openAt(WIKI);
  const brainRead = Promise.withResolvers<void>();
  const destination = admitsReaderAfter(window, brainRead.promise);
  const panes: PaneVisibilityRequest[] = [];
  onTestFinished(paneVisibilityStore.subscribeRequests((request) => panes.push(request)));
  panes.length = 0;

  const followed = goToWindowTarget(window.router, pageAt(LAUNCH));
  await expect.poll(destination.asked).toBeGreaterThan(0);
  await expect.poll(addressShown).toBe(LAUNCH);
  await window.router.navigate({ href: '/acme/wiki/~/settings/people' });
  brainRead.resolve();
  await followed;

  expect(addressShown()).toBe('/acme/wiki/?settings=people');
  expect(panes).toEqual([]);
});

test('a heading chosen in the editor while a page link asks about uploads is where the window stays', async () => {
  const window = await openAt('/acme/wiki/~/first');
  const response = Promise.withResolvers<Response>();
  const queue = createCloudUploadQueue({ client: testUploadClient(() => response.promise) });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentDocName: 'notes',
  });
  onTestFinished(async () => {
    upload.cancel();
    response.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  });

  admitsReader(window);
  window.bridge.sendTarget(pageAt(LAUNCH));
  const leave = await screen.findByRole('button', { name: 'Switch and stop uploads' });
  pushRoute('#/first#goals');
  await expect.poll(addressShown).toBe('/acme/wiki/~/first#goals');
  await userEvent.click(leave);

  await expect.poll(() => window.bridge.requests.targetsNotFollowed).toBe(1);
  expect(addressShown()).toBe('/acme/wiki/~/first#goals');
});

test('a running window handed the web address of a settings page whose brain answers that the session ended keeps that page for after sign-in', async () => {
  const window = await openAt(WIKI);
  const navigations = catchPageNavigations();
  window.endpoint.answerCloud('workspaces.brains.get', () =>
    window.endpoint.stateAnswer('signed_out'),
  );
  const settings = '/acme/team-plans/~/settings/people';

  window.bridge.sendTarget(pageAt(settings));

  await expect.poll(() => navigations.length).toBe(1);
  expect(new URL(navigations[0]?.url ?? '').searchParams.get('path')).toBe(
    '/acme/team-plans/?settings=people',
  );
  expect(accountSignInHref('/acme/team-plans', '#/plans/launch.md')).toBe(
    `/cloud_page?${new URLSearchParams({ server: DESKTOP_CLOUD_SERVER, path: LAUNCH })}`,
  );
});

test('settings of another brain whose access check answers that the session ended keep their section for after sign-in', async () => {
  const window = await openAt(WIKI);
  const navigations = catchPageNavigations();
  window.endpoint.answerCloud('workspaces.brains.get', () =>
    window.endpoint.stateAnswer('signed_out'),
  );

  void openBrainSettingsFor(
    window.router,
    { workspace: 'acme', brain: 'team-plans', name: 'Team plans', refreshBrains: () => {} },
    'people',
  );

  await expect.poll(() => navigations.length).toBe(1);
  expect(new URL(navigations[0]?.url ?? '').searchParams.get('path')).toBe(
    '/acme/team-plans/?settings=people',
  );
});

test('a signed-out window handed again the link it waits at tells main nothing', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(LAUNCH),
    prepare: (endpoint) => {
      signedOut(endpoint);
      endpoint.setBackgroundHostStatus('running');
    },
  });
  await window.shownAt('/cloud_page');
  await screen.findByRole('heading', { name: "You're signed out" });

  const navigate = vi.spyOn(window.router, 'navigate');
  window.bridge.sendTarget(pageAt(LAUNCH));
  await expect.poll(() => navigate.mock.calls.length).toBe(1);
  await navigate.mock.results[0]?.value;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.bridge.requests.targetsNotFollowed).toBe(0);

  window.bridge.sendTarget(pageAt('/acme/wiki/'));
  await window.shownAt('/cloud_page');
  await expect
    .poll(() => new URLSearchParams(window.router.history.location.search).get('path'))
    .toBe('/acme/wiki/');
  expect(window.bridge.requests.targetsNotFollowed).toBe(0);
});

test('a window opened for the web address of a heading starts at that heading', async () => {
  await openAt(`${LAUNCH}#goals`);
});

test.each([
  ['an address outside every brain', DESKTOP_CLOUD_SERVER, '/auth/authorize'],
  ['an address on another Cloud', 'https://other-cloud.example', LAUNCH],
  [
    'an address whose earlier form leads out of the brain',
    DESKTOP_CLOUD_SERVER,
    '/acme/wiki#/../../../~/account',
  ],
])('a window handed %s says there is no such page', async (_name, server, path) => {
  const window = await openAt(WIKI);

  window.bridge.sendTarget({ kind: 'cloud-page', server, path } as WindowTarget);

  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
  await window.shownAt('/cloud_page');
  await expect
    .poll(() => window.bridge.requests.reports.at(-1)?.view)
    .toEqual({ kind: 'other', place: null });
});

test('a window opened for the web address of a page while signed out offers sign-in there, and signing in loads that address again', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(`${LAUNCH}#goals`),
    answers: { signIn: () => answer.promise },
    prepare: (endpoint) => {
      signedOut(endpoint);
      endpoint.setBackgroundHostStatus('running');
    },
  });
  await window.shownAt('/cloud_page');
  await screen.findByRole('heading', { name: "You're signed out" });
  await expect
    .poll(() => window.bridge.requests.reports.at(-1)?.view)
    .toEqual({
      kind: 'other',
      place: null,
      waitsForBrain: { server: DESKTOP_CLOUD_SERVER, path: '/acme/team-plans' },
    });
  const shown = globalThis.window.location.href;
  const navigations = catchPageNavigations();

  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });

  await expect.poll(() => navigations).toEqual([{ navigationType: 'reload', url: shown }]);
});

test('a window that loads the sign-in page again after sign-in names the brain it waits for while it checks that brain', async () => {
  const brainRead = Promise.withResolvers<void>();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/cloud_page?${new URLSearchParams({ server: DESKTOP_CLOUD_SERVER, path: LAUNCH })}`,
    prepare: (endpoint) => {
      signedIn(endpoint);
      endpoint.answerCloud('workspaces.brains.get', async () => {
        await brainRead.promise;
        return noSuchBrain();
      });
    },
  });
  onTestFinished(() => brainRead.resolve());

  await expect
    .poll(
      () => window.router.state.matches.find((match) => match.routeId === '/cloud_page')?.status,
    )
    .toBe('pending');
  await expect
    .poll(() => window.bridge.requests.reports.at(-1)?.view)
    .toEqual({
      kind: 'other',
      place: null,
      waitsForBrain: { server: DESKTOP_CLOUD_SERVER, path: '/acme/team-plans' },
    });
});

test('a window opened for the web address of a page whose account cannot be read logs why, without the address', async () => {
  const warn = vi.spyOn(console, 'warn');
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(LAUNCH),
    prepare: (endpoint) => {
      endpoint.setBackgroundHostStatus('running');
      endpoint.answerLocal('account.get', () => {
        throw new TypeError('the endpoint at /acme/team-plans went away');
      });
    },
  });

  await expect
    .poll(() => warn.mock.calls.find(([message]) => String(message).startsWith('[cloud-page]')))
    .toEqual(['[cloud-page] the account of this computer could not be read (TypeError)']);
  const logged = JSON.stringify(
    warn.mock.calls.filter(([message]) => String(message).startsWith('[cloud-page]')),
  );
  expect(logged).not.toContain('team-plans');
});

test('a window opened for the web address of a page whose brain answers that the session ended offers sign-in there', async () => {
  readsWithoutWaiting();
  const navigations = catchPageNavigations();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: pageAt(LAUNCH),
    prepare: (endpoint) => {
      signedIn(endpoint);
      endpoint.answerCloud('workspaces.brains.get', () => endpoint.stateAnswer('signed_out'));
    },
  });

  expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeTruthy();
  await window.shownAt('/cloud_page');
  expect(navigations).toEqual([]);
});

test('a running window handed the web address of a page while signed out offers sign-in there', async () => {
  const window = await openDesktopWindow({ windowKind: 'main', prepare: signedOut });
  await window.shownAt('/this-device/');

  window.bridge.sendTarget(pageAt(LAUNCH));

  await window.shownAt('/cloud_page');
  expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeTruthy();
});
