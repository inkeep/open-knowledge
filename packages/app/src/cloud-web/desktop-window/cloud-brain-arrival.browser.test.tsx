import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { brainKey, parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { subscribeToOpenAgentChatRequests } from '@/comments/open-agent-chat';
import { openBrainWindow } from '@/components/brain-window.test-helper';
import { hydrateEditorWorkspace, NO_RECORDED_TAB_IDS } from '@/editor/editor-panes';
import {
  assetTabId,
  createEditorTabSessionState,
  docTabId,
  editorTabSessionItem,
  writeEditorTabSession,
} from '@/editor/editor-tabs';
import {
  pageListRefreshInFlightAttempt,
  subscribePageListRefreshes,
} from '@/editor/page-list-cache';
import { pushRoute } from '@/lib/app-route';
import { resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { clients } from '@/lib/data/clients/installed-clients';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { answerAsAnEmptyCloudBrain } from '@/lib/desktop-cloud-host.test-helper';
import { pageExtensionOf } from '@/lib/listed-entry';
import { recheckReleaseFloorAfterUnreadableAnswer } from '@/lib/release-floor-recheck';
import { documentItem, filesAnswer } from '@/test-utils/file-items.test-helper';
import { withCleanup } from '../../../tests/with-cleanup.test-helper';
import { takePlaceInNavigationOrder } from '../brain-switch';
import { shellQueries } from '../shell-data';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { desktopWindowRouter } from './window-router';
import { goToWindowTarget } from './window-targets';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const TEAM_PLANS = {
  host: 'cloud',
  server: DESKTOP_CLOUD_SERVER,
  brainId: issued(parseCloudBrainId(BRAIN_ID)),
} as const;
const AT_TEAM_PLANS = `/cloud_brain/${BRAIN_ID}`;

let releaseHeldWork: (() => Promise<void>) | undefined;

afterEach(async () => {
  try {
    await releaseHeldWork?.();
  } finally {
    releaseHeldWork = undefined;
    cleanup();
    queryClient.clear();
  }
});

function readsWithoutWaiting(): void {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retryDelay: 0 } });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
}

function signedInThisComputer(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: 'usr_ada',
    email: null,
    saved: true,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
}

function frameReadsUnanswered(endpoint: LocalEndpointStandIn): void {
  for (const operation of ['me.get', 'workspaces.list', 'me.sharedDocuments.list'] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
}

function cloudCallsThrough(endpoint: LocalEndpointStandIn): readonly string[] {
  return endpoint.requests
    .filter((request) => !request.url.pathname.startsWith('/v1/local/'))
    .map((request) => `${request.method} ${request.url.pathname}`);
}

function onPage(heading: HTMLElement) {
  const page = heading.closest<HTMLElement>('[data-slot="empty"]');
  if (page === null) throw new Error('The heading is not on a page state.');
  return within(page);
}

function refused(): Response {
  const envelope = publicApiErrorEnvelope('NOT_FOUND', 'Project not found');
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
}

test('a window opened for a Cloud brain this account cannot open shows that the brain is not available, and keeps the brain as its place', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', refused);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', {
    name: "This brain isn't available",
  });
  await expect.poll(() => document.activeElement).toBe(heading);
  expect(
    screen.getByText('It may have been moved or deleted, or you may not have access to it.'),
  ).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Go to Home' })).toBeTruthy();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
});

test('a window opened for a Cloud brain logs how long finding the brain took and what it found', async () => {
  readsWithoutWaiting();
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', refused);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "This brain isn't available" });
  const arrivals = info.mock.calls.filter(([line]) => String(line).startsWith('[cloud-arrival]'));
  expect(arrivals).toEqual([[expect.stringContaining('[cloud-arrival] refused after ')]]);
  expect(arrivals[0]?.[0]).toContain('(account ');
  expect(arrivals[0]?.[0]).toMatch(/at \d+ms after the page loaded$/);
});

test('a window that cannot say who is signed in logs why the account read failed', async () => {
  readsWithoutWaiting();
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  const arrivals = info.mock.calls.filter(([line]) => String(line).startsWith('[cloud-arrival]'));
  expect(arrivals).toEqual([
    [
      expect.stringContaining(
        '[cloud-arrival] cannot-say (TypeError: The local endpoint answered cloud_unreachable.) after ',
      ),
    ],
  ]);
});

test('a target naming a page of a Cloud brain this account cannot open says the page is not available', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: TEAM_PLANS,
      destination: { kind: 'doc', path: storedDocumentPath('plans/q4 review.md') },
    },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', refused);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  expect(await screen.findByRole('heading', { name: "This page isn't available" })).toBeTruthy();
  expect(
    screen.getByText('It may have been moved or deleted, or you may not have access to it.'),
  ).toBeTruthy();
});

test('a Cloud brain on another Cloud server is not available, and the window asks no Cloud about it', async () => {
  readsWithoutWaiting();
  const elsewhere = {
    ...TEAM_PLANS,
    server: issued(parseCloudServer('https://other-cloud.example')),
  } as const;
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: elsewhere },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  expect(await screen.findByRole('heading', { name: "This brain isn't available" })).toBeTruthy();
  expect(cloudCallsThrough(window.endpoint)).not.toContain(`GET /v1/brains/${BRAIN_ID}`);
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: elsewhere }, toasts: null });
});

test('when the Cloud cannot be reached the window says it could not open the brain, and keeps the brain as its place', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', { name: "Couldn't open this brain" });
  expect(onPage(heading).getByRole('button', { name: 'Try again' })).toBeTruthy();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
});

test.each(['main', 'note'] as const)(
  'when the first brain read is unreadable and this build is under the release floor, a %s window offers the update once',
  async (windowKind) => {
    readsWithoutWaiting();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const verdict = Promise.withResolvers<void>();
    const floorReads: string[] = [];
    onTestFinished(async () => {
      verdict.resolve();
      if (floorReads.length > 0) await recheckReleaseFloorAfterUnreadableAnswer();
      resetAppUpdateRequiredForTests();
      warn.mockRestore();
    });
    const window = await openDesktopWindow({
      windowKind,
      startTarget: { kind: 'brain', brain: TEAM_PLANS },
      prepare: (endpoint) => {
        signedInThisComputer(endpoint);
        frameReadsUnanswered(endpoint);
        endpoint.answerCloud('brains.get', () => Response.json({ id: BRAIN_ID, createdAt: 42 }));
        endpoint.answerLocal('cloudRelease.get', async () => {
          floorReads.push('read');
          await verdict.promise;
          return { kind: 'outdated', appVersion: '1.0.0-beta.10', minAppVersion: '1.0.0-beta.11' };
        });
      },
    });

    await window.shownAt(AT_TEAM_PLANS);
    await screen.findByRole('heading', { name: "Couldn't open this brain" });
    expect(screen.queryByTestId('app-update-required-banner')).toBeNull();
    await expect.poll(() => floorReads.length).toBeGreaterThan(0);
    verdict.resolve();
    const banner = await screen.findByTestId('app-update-required-banner');
    expect(banner.textContent).toContain("This version can't save to the cloud anymore.");
  },
);

test('when this computer cannot say who is signed in the window says the account could not be loaded, never that it is signed out', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  expect(onPage(heading).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByText("You're signed out")).toBeNull();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
});

test('a brain that could not read the account opens when the account read later answers', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      frameReadsUnanswered(endpoint);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  endpointAnswerReadableAccount(window.endpoint);
  await expect
    .poll(() => {
      window.endpoint.sendEvent('account');
      return desktopWindowRouter().state.resolvedLocation?.pathname;
    })
    .toBe('/acme/team-plans/');
});

test('a brain that could not read the account opens when the background process comes back while an account retry is still reading', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      frameReadsUnanswered(endpoint);
    },
  });
  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  const heldReads: (() => void)[] = [];
  window.endpoint.answerLocal(
    'account.get',
    () =>
      new Promise<Response>((resolve) => {
        heldReads.push(() => resolve(window.endpoint.stateAnswer('cloud_unreachable')));
      }),
  );
  const backgroundProcess = issued(clients().thisComputer ?? undefined).backgroundProcess;

  window.endpoint.setBackgroundHostStatus('running');
  await expect.poll(() => heldReads.length).toBe(1);
  window.endpoint.setBackgroundHostStatus('connecting');
  await expect.poll(() => backgroundProcess.current()).toBe('connecting');
  window.endpoint.setBackgroundHostStatus('running');
  await expect.poll(() => backgroundProcess.current()).toBe('running');
  endpointAnswerReadableAccount(window.endpoint);
  heldReads[0]?.();

  await window.shownAt('/acme/team-plans/');
});

test('a brain that could not read the account opens once the account is readable when the background process was already running', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () =>
        screen.queryByRole('heading', { name: "Your account couldn't be loaded." }) === null
          ? endpoint.stateAnswer('cloud_unreachable')
          : {
              kind: 'signed_in',
              cloudOrigin: DESKTOP_CLOUD_SERVER,
              accountId: 'usr_ada',
              email: null,
              saved: true,
            },
      );
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('running');
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  expect(issued(clients().thisComputer ?? undefined).backgroundProcess.current()).toBe('running');

  await window.shownAt('/acme/team-plans/');
});

function endpointAnswerReadableAccount(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: 'usr_ada',
    email: null,
    saved: true,
  }));
  teamPlansReadable(endpoint);
}

function teamPlansRecord() {
  return {
    kind: 'cloud' as const,
    id: BRAIN_ID,
    workspaceId: 'wsp_acme',
    name: 'Team plans',
    alias: 'team-plans',
    description: '',
    audience: 'team' as const,
    status: 'ready' as const,
    origin: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    url: 'https://cloud.example/acme/team-plans/',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    lastOpenedAt: null,
    owners: [],
  };
}

function teamPlansReadable(
  endpoint: LocalEndpointStandIn,
  beforeAnswer: () => Promise<void> = async () => {},
): void {
  let asked = 0;
  endpoint.answerCloud('brains.get', async () => {
    asked += 1;
    if (asked === 1) await beforeAnswer();
    return Response.json(teamPlansRecord());
  });
}

function addressesTaken(): readonly string[] {
  const seen: string[] = [];
  const stop = desktopWindowRouter().history.subscribe(({ location }) =>
    seen.push(location.pathname),
  );
  onTestFinished(stop);
  return seen;
}

const Q4_REVIEW = { kind: 'doc', path: storedDocumentPath('plans/q4 review.md') } as const;

test('a window opened for a Cloud brain this account can open goes to the brain at the document, leaving no step behind in its history', async () => {
  const initialHistoryLength = globalThis.window.history.length;
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });

  await window.shownAt('/acme/team-plans/');
  expect(desktopWindowRouter().state.location.hash).toBe('/plans/q4 review.md');
  expect(desktopWindowRouter().history.length).toBe(initialHistoryLength);
});

test('a running window handed a Cloud brain it can show moves there in place, never through the address by identity', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  await window.shownAt('/');
  const visited = addressesTaken();

  window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW });

  await window.shownAt('/acme/team-plans/~/plans/q4 review.md');
  expect(desktopWindowRouter().state.location.hash).toBe('');
  expect(visited.some((pathname) => pathname.startsWith('/acme/team-plans/~/plans/'))).toBe(true);
  expect(visited.filter((pathname) => pathname.startsWith('/cloud_brain/'))).toEqual([]);
});

test("a target naming a document in the Cloud brain a window already shows keeps that brain's page mounted", async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  await window.shownAt('/acme/team-plans/');
  const brainPage = await screen.findByRole('heading', { level: 1 });
  const visited = addressesTaken();

  window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW });

  await expect
    .poll(() => desktopWindowRouter().state.location.pathname)
    .toBe('/acme/team-plans/~/plans/q4 review.md');
  expect(brainPage.isConnected).toBe(true);
  expect(visited).not.toEqual([]);
  expect(visited.filter((pathname) => pathname.startsWith('/cloud_brain/'))).toEqual([]);
});

test('a target naming no destination in the Cloud brain a window shows at a document leaves the window at that document', async () => {
  readsWithoutWaiting();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  await window.shownAt('/acme/team-plans/');
  window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW });
  await window.shownAt('/acme/team-plans/~/plans/q4 review.md');

  const delivery = window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS });
  await expect
    .poll(() => window.bridge.requests.reports.some(({ settled }) => (settled ?? 0) >= delivery))
    .toBe(true);

  expect(desktopWindowRouter().state.location.pathname).toBe(
    '/acme/team-plans/~/plans/q4 review.md',
  );
});

async function openDuringInitialSelection(
  selection: 'saved-page' | 'readme' | 'removed-attachment' | 'remapped-document' = 'saved-page',
) {
  readsWithoutWaiting();
  const { id: userId } = SETTINGS_API_ACCOUNT;
  const previousTab = docTabId('before-kill.md');
  const restoringAttachment =
    selection === 'removed-attachment' || selection === 'remapped-document';
  const tabSession = issued(
    editorTabSessionItem(
      {
        per: 'brain',
        brain: {
          host: 'cloud',
          account: { server: DESKTOP_CLOUD_SERVER, accountId: userId },
          brainId: TEAM_PLANS.brainId,
        },
      },
      'main',
    ),
  );
  onTestFinished(() => {
    tabSession.remove();
  });
  if (selection !== 'readme') {
    const panes = [
      {
        id: 'pane-main',
        openTabs: [previousTab],
        pinnedTabIds: [],
        activeTabId: previousTab,
        size: 100,
      },
    ];
    if (restoringAttachment) {
      const attachment = assetTabId(
        selection === 'removed-attachment' ? 'deleted.pdf' : 'settings.json',
      );
      panes[0].size = 50;
      panes.push({
        id: 'pane-attachment',
        openTabs: [attachment],
        pinnedTabIds: [],
        activeTabId: attachment,
        size: 50,
      });
    }
    writeEditorTabSession(
      tabSession,
      createEditorTabSessionState(
        hydrateEditorWorkspace({
          panes,
          focusedPaneId: restoringAttachment ? 'pane-attachment' : 'pane-main',
        }),
        NO_RECORDED_TAB_IDS,
      ),
    );
  }

  const bootstrap = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  if (!restoringAttachment) listing.resolve();
  const listingApplied = Promise.withResolvers<void>();
  const stopWatchingListing = subscribePageListRefreshes(({ snapshot }) => {
    if (snapshot.confirmed) listingApplied.resolve();
  });
  let bootstrapAsked = false;
  let linkAsked = false;
  releaseHeldWork = async () => {
    stopWatchingListing();
    bootstrap.resolve();
    lookup.resolve();
    listing.resolve();
    if (restoringAttachment) await expect.poll(pageListRefreshInFlightAttempt).toBeNull();
  };
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      answerAsAnEmptyCloudBrain(endpoint);
      teamPlansReadable(endpoint);
      const teamPlansBrain = () => ({
        kind: 'cloud' as const,
        id: BRAIN_ID,
        workspaceId: 'wsp_acme',
        name: 'Team plans',
        alias: 'team-plans',
        description: '',
        audience: 'team' as const,
        status: 'ready' as const,
        origin: null,
        url: null,
        collabUrl: null,
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
      });
      endpoint.answerCloud('workspaces.brains.get', teamPlansBrain);
      for (const operation of [
        'me.invitations.list',
        'me.joinableWorkspaces.list',
        'workspaces.get',
        'brains.site.pages.list',
        'brains.documents.lookup',
        'brains.members.list',
      ] as const)
        endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerCloud('me.brains.markOpened', () => ({
        brainId: BRAIN_ID,
        lastOpenedAt: '2026-11-17T12:00:00Z',
      }));
      endpoint.answerCloud('brains.list', () => ({ items: [], nextCursor: null }));
      const documentPaths = [
        selection === 'readme' ? 'README.md' : 'before-kill.md',
        'plans/q4 review.md',
      ];
      if (selection === 'remapped-document') documentPaths.push('settings.json');
      const documents = documentPaths.map((path) =>
        documentItem(path, {
          size: 1,
          title: path.slice(0, path.length - pageExtensionOf(path).length),
        }),
      );
      endpoint.answerCloud('brains.files.list', async (request) => {
        await listing.promise;
        return filesAnswer(documents)(request);
      });
      endpoint.answerCloud('brains.server.get', async () => {
        bootstrapAsked = true;
        await bootstrap.promise;
        return {
          serverInstanceId: 'restored-tab-brain',
          runtimeVersion: '0.0.0-unknown',
          protocolVersion: 1,
          serves: {
            history: false,
            comments: false,
            search: false,
            uploads: false,
            trash: false,
            deleteUndo: false,
            linkGraph: false,
            agentThreads: false,
            skillMoves: false,
          },
          uploadLimits: null,
          trashRetentionDays: null,
          collaborationKeepAlive: null,
          editorOpenByteLimit: null,
        };
      });
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      endpoint.answerRelay((relay) => relay.join());
    },
  });
  await desktop.shownAt('/acme/team-plans/');
  await expect.poll(() => bootstrapAsked).toBe(true);
  teamPlansReadable(desktop.endpoint, async () => {
    linkAsked = true;
    await lookup.promise;
  });
  await queryClient.invalidateQueries({
    queryKey: shellQueries(userId).brain(BRAIN_ID).queryKey,
    refetchType: 'none',
  });

  return {
    desktop,
    lookup: lookup.promise,
    noteLookup() {
      linkAsked = true;
    },
    releaseListing() {
      listing.resolve();
      return listingApplied.promise;
    },
    releaseLookup: lookup.resolve,
    async allowInitialSelection() {
      await expect.poll(() => linkAsked).toBe(true);
      bootstrap.resolve();
      if (selection === 'readme') await listingApplied.promise;
    },
    async follow(
      target: Parameters<typeof goToWindowTarget>[1],
      whileFollowing: () => Promise<void>,
    ) {
      const following = goToWindowTarget(desktop.router, target);
      void following.catch(() => {});
      await withCleanup(whileFollowing, [
        async () => {
          bootstrap.resolve();
          lookup.resolve();
          listing.resolve();
          await following;
        },
      ]);
    },
  };
}

test('a Cloud link opens its document when the previous tab restores during lookup', async () => {
  const start = await openDuringInitialSelection();
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('Back during the save for a Cloud link keeps the page the reader returned to', async () => {
  const start = await openDuringInitialSelection();
  const saved = Promise.withResolvers<void>();
  let saving = false;
  const otherBrainId = issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000002'));
  start.desktop.endpoint.answerCloud('brains.get', async (request) => {
    if (new URL(request.url).pathname.split('/')[3] !== otherBrainId)
      return Response.json(teamPlansRecord());
    start.noteLookup();
    await start.lookup;
    return {
      id: otherBrainId,
      workspaceId: 'wsp_acme',
      name: 'Other brain',
      alias: 'other-brain',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      collabUrl: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      url: 'https://cloud.example/acme/other-brain/',
      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    };
  });

  let unregister = () => {};
  try {
    await start.follow(
      {
        kind: 'brain',
        brain: { ...TEAM_PLANS, brainId: otherBrainId },
        destination: { kind: 'agent-session', agentSession: 'unopened-session' },
      },
      async () => {
        try {
          await start.allowInitialSelection();
          await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
          unregister = registerBrainSessionRecovery({
            save: () => {
              saving = true;
              return saved.promise;
            },
            resume: () => {},
          });
          start.releaseLookup();
          await expect.poll(() => saving).toBe(true);
          const history = start.desktop.router.history;
          const destination = {
            pathname: '/acme/team-plans/',
            index: history.location.state.__TSR_index - 1,
          };
          let replacement: typeof destination | undefined;
          const back = Promise.withResolvers<{
            replacement: typeof destination | undefined;
            landing: typeof destination;
          }>();
          const stopWatching = history.subscribe(({ action, location }) => {
            const entry = { pathname: location.pathname, index: location.state.__TSR_index };
            if (action.type === 'REPLACE') replacement = entry;
            if (action.type === 'BACK' || (action.type === 'GO' && action.index === 0)) {
              back.resolve({ replacement, landing: entry });
            }
          });
          const unblock = history.block({
            blockerFn: ({ action }) => {
              if (action === 'BACK') {
                globalThis.window.history.replaceState(globalThis.window.history.state, '');
              }
              return false;
            },
            enableBeforeUnload: false,
          });
          try {
            globalThis.window.history.back();
            await expect.poll(() => back.promise).toBeDefined();
            expect(await back.promise).toEqual({ replacement: destination, landing: destination });
            await start.desktop.shownAt('/acme/team-plans/');
          } finally {
            unblock();
            stopWatching();
          }
        } finally {
          saved.resolve();
        }
      },
    );
  } finally {
    unregister();
  }

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
  const chatRequests: string[] = [];
  const stop = subscribeToOpenAgentChatRequests(
    (chatId) => chatRequests.push(chatId),
    brainKey({ ...TEAM_PLANS, brainId: otherBrainId }),
  );
  stop();
  expect(chatRequests).toEqual([]);
});

test('Back to the starting local document supersedes a pending Cloud arrival', async () => {
  const { innerWidth: width, innerHeight: height } = globalThis.window;
  onTestFinished(() => page.viewport(width, height));
  const desktop = await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md', 'plan.md'],
    documentText: (path) => `Text for ${path}`,
  });
  const history = desktop.router.history;
  const first = `${history.location.pathname}#/note.md`;
  const second = `${history.location.pathname}#/plan.md`;
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(page.getByText('Text for note.md', { exact: true })).toBeVisible();
  expect(history.location.href).toBe(first);
  const firstIndex = history.location.state.__TSR_index;
  expect(firstIndex).toBe(0);

  const order = takePlaceInNavigationOrder(desktop.router);
  let markedAfterFragment = false;
  let enteredFragment = false;
  const returned = Promise.withResolvers<number>();
  onTestFinished(
    history.subscribe(({ action, location }) => {
      if (location.href === second) {
        if (action.type === 'GO' && location.state.__TSR_index === 0) enteredFragment = true;
        if (action.type === 'REPLACE' && location.state.__TSR_index === undefined)
          markedAfterFragment = enteredFragment;
      }
      if (action.type === 'GO' && location.href === first)
        returned.resolve(location.state.__TSR_index);
    }),
  );
  pushRoute('#/plan.md');
  await expect.element(page.getByText('Text for plan.md', { exact: true })).toBeVisible();
  expect(markedAfterFragment).toBe(true);

  globalThis.window.history.back();
  await expect.poll(() => returned.promise).toBe(firstIndex);
  expect(history.location).toMatchObject({ href: first, state: { __TSR_index: firstIndex } });
  expect(order.superseded()).toBe(true);
});

test('closing the restored tab during link lookup keeps the new root entry', async () => {
  const start = await openDuringInitialSelection();
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
    start.desktop.sendMenuAction('close-active-tab-or-window');
    await start.desktop.shownAt('/acme/team-plans/');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
});

test('a Cloud link opens its document when a new window selects its README during lookup', async () => {
  const start = await openDuringInitialSelection('readme');
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt('/acme/team-plans/~/README.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('a Cloud link survives removal of a missing attachment from the restored tabs', async () => {
  const start = await openDuringInitialSelection('removed-attachment');
  const visited = addressesTaken();
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await expect.poll(() => visited.some((address) => address.endsWith('/deleted.pdf'))).toBe(true);
    await start.releaseListing();
    await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('a Cloud link survives automatic reconciliation at the same visible address', async () => {
  const start = await openDuringInitialSelection('remapped-document');
  const remapped = '/acme/team-plans/~/settings.json';
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt(remapped);
    const restored = start.desktop.router.history.location;
    await start.releaseListing();
    await expect
      .poll(() => start.desktop.router.history.location.state.__TSR_index)
      .toBe(restored.state.__TSR_index + 1);
    expect(start.desktop.router.history.location.href).toBe(restored.href);
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});
