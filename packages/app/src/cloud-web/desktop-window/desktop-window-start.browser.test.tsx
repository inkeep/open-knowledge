import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainOpenAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page as browserPage, userEvent } from 'vitest/browser';
import { recordNoticeAttachments, shownNotices } from '@/components/ui/base-toast.test-helper';
import { getBrainScopeGeneration, getShownBrain } from '@/lib/brain-scope';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import {
  framesPassed,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { signedInSessionQueryOptions } from '../shell-data';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer as serveDeviceBrain,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
  openTerminalWindow,
} from './desktop-window.test-helper';
import { desktopWindowRouter } from './window-router';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

afterEach(() => {
  cleanup();
  queryClient.clear();
});

const OPENED_EARLIER: LocalListedBrain = {
  id: '6f1c2a40-7b3e-4f0a-9d51-2c8e4b7a9e10',
  name: 'Ledger',
  description: '',
  lastOpenedAt: '2026-11-02T09:00:00.000Z',
  createdAt: null,
  folder: '/Users/ada/Documents/Ledger',
  availability: { kind: 'available' },
};

const OPENED_LAST: LocalListedBrain = {
  id: '9a7d3b12-5e64-4c8f-b0a2-71f3d6e8c405',
  name: 'Field notes',
  description: '',
  lastOpenedAt: '2026-11-09T09:00:00.000Z',
  createdAt: null,
  folder: '/Users/ada/Documents/Field notes',
  availability: { kind: 'available' },
};

const OPENED_LATER_BUT_UNKNOWN: LocalListedBrain = {
  id: '5d3b9e71-0a4c-4f62-b8d7-e1c2a3f40597',
  name: 'Shared drive notes',
  description: '',
  lastOpenedAt: '2026-11-15T09:00:00.000Z',
  createdAt: null,
  folder: '/Volumes/Shared/Notes',
  availability: { kind: 'unchecked' },
};

const OPENED_LATER_BUT_UNAVAILABLE: LocalListedBrain = {
  id: 'c2e8f4a6-1d97-4b3c-8e05-94a7b1c6d238',
  name: 'Archive',
  description: '',
  lastOpenedAt: '2026-11-16T09:00:00.000Z',
  createdAt: null,
  folder: '/Volumes/Backup/Archive',
  availability: { kind: 'unavailable', reason: 'folder-missing' },
};

test.each([
  ['cannot be opened', OPENED_LATER_BUT_UNAVAILABLE],
  ['may not open, its folder not having answered', OPENED_LATER_BUT_UNKNOWN],
])(
  'a signed-out main window with no start target opens the ready local brain this computer opened most recently, past a later one that %s, asking the Cloud nothing',
  async (_skipped, openedLater) => {
    const window = await openDesktopWindow({
      windowKind: 'main',
      answers: { open: () => new Promise(() => {}) },
      prepare: (endpoint) => {
        signedOutThisComputer(endpoint);
        endpoint.answerLocal('brains.list', () => ({
          items: [OPENED_EARLIER, OPENED_LAST, openedLater],
          nextCursor: null,
        }));
      },
    });

    await window.shownAt(`/this-device/${OPENED_LAST.id}/`);
    expect(cloudCallsThrough(window.endpoint)).toEqual([]);
  },
);

test('device startup reaches the local home without a session or Cloud request', async () => {
  const read = vi.fn(() => ({ kind: 'signed_out' as const, cloudOrigin: DESKTOP_CLOUD_SERVER }));
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    beforeStart: () => {
      if (!window.okDesktop) throw new Error('Missing bridge');
      Object.assign(window.okDesktop.config, {
        cloudServer: null,
        updateEligibility: 'self-managed',
      });
    },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', read);
      endpoint.answerLocal('brains.list', () => ({
        items: [OPENED_LATER_BUT_UNAVAILABLE],
        nextCursor: null,
      }));
    },
  });
  await desktop.shownAt('/this-device/');
  expect((await screen.findAllByText(OPENED_LATER_BUT_UNAVAILABLE.name)).length).toBeGreaterThan(0);
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(cloudCallsThrough(desktop.endpoint)).toEqual([]);
});

test("a signed-out main window with no start target and no ready local brain lands on This Mac's Home, asking the Cloud nothing", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [OPENED_LATER_BUT_UNAVAILABLE],
        nextCursor: null,
      }));
    },
  });

  await window.shownAt('/this-device/');
  expect(await screen.findByText(OPENED_LATER_BUT_UNAVAILABLE.name)).toBeTruthy();
  expect(cloudCallsThrough(window.endpoint)).toEqual([]);
});

test("a main window whose computer cannot say who is signed in still lands on This Mac's Home, asking the Cloud nothing", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt('/this-device/');
  expect(cloudCallsThrough(window.endpoint)).toEqual([]);
});

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const LOCAL_BRAIN = { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) } as const;

function cloudCallsThrough(endpoint: LocalEndpointStandIn): readonly string[] {
  return endpoint.requests
    .filter((request) => !request.url.pathname.startsWith('/v1/local/'))
    .map((request) => `${request.method} ${request.url.pathname}`);
}

function signedOutThisComputer(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
}

test("a main window started at This Mac's Home with an arrival shows that arrival's notice", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-not-a-brain', folder: '/Users/ada/Documents/Notes' },
    },
    prepare: signedOutThisComputer,
  });

  await window.shownAt('/this-device');
  expect(await screen.findByText("isn't a brain on this device.", { exact: false })).toBeTruthy();
});

test('a migration request from Settings lands on device Home with the composer migration request', async () => {
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'settings', section: 'about' },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({ items: [OPENED_EARLIER], nextCursor: null }));
    },
  });
  const migrate = { kind: 'this-mac-home', arrival: { kind: 'migrate-projects' } } as const;
  desktop.bridge.sendTarget(migrate);
  await desktop.shownAt('/this-device/');
  expect(desktop.router.history.location.state.thisMacArrival).toEqual(migrate.arrival);
  expect(screen.queryByRole('dialog', { name: 'Migrate projects' })).toBeNull();
});

test('a main window started at a local brain asks main to open that brain', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    },
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });

  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  await expect
    .poll(() => window.bridge.requests.open.map((request) => request.brainId))
    .toEqual([BRAIN_ID]);
  await expect
    .poll(() => window.bridge.requests.reports)
    .toEqual([{ view: { kind: 'brain', brain: LOCAL_BRAIN, name: null }, toasts: null }]);
});

test("a main window on a local brain's settings page reports that brain to main, with the name this computer lists for it", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    },
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({ items: [ATLAS], nextCursor: null }));
    },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  await desktopWindowRouter().navigate({
    to: '/this-device/$brainId/~/settings/$',
    params: { brainId: BRAIN_ID, _splat: 'general' },
  });

  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  expect(desktopWindowRouter().state.location.searchStr).toBe('?settings=general');
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'brain', brain: LOCAL_BRAIN, name: 'Atlas' }, toasts: null });
});

test.each(['/this-device/old%2Fbrain/', '/this-device/old%2Fbrain/~/settings/preferences'])(
  '%s in a main window says the address does not match a brain this version can open and how to add a folder brain back, links to Home, and asks main to open no brain',
  async (address) => {
    const window = await openDesktopWindow({
      windowKind: 'main',
      startAddress: address,
      answers: { open: () => new Promise(() => {}) },
      prepare: signedOutThisComputer,
    });

    const heading = await screen.findByRole('heading', { name: "This brain can't be opened" });
    expect(heading).toBeVisible();
    expect(
      screen.getByText("Its address doesn't match a brain this version of OpenKnowledge can open."),
    ).toBeVisible();
    expect(
      screen.getByText(
        'If it was a brain for a folder on this device, open that folder again and follow any steps shown.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(window.router.state.location.pathname).toBe(address);
    expect(window.bridge.requests.open).toEqual([]);

    await userEvent.click(screen.getByRole('link', { name: 'Go to Home' }));
    await window.shownAt('/this-device/');
  },
);

test('in a window too short for the page about a brain that cannot be opened, its heading starts in view and the page scrolls to its way Home', async () => {
  const [width, height] = [innerWidth, innerHeight];
  onTestFinished(() => browserPage.viewport(width, height));
  await browserPage.viewport(1000, 240);
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/this-device/old%2Fbrain/',
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });

  const heading = await screen.findByRole('heading', { name: "This brain can't be opened" });
  const card = heading.closest<HTMLElement>('[data-slot="shell-page"]');
  if (card === null) throw new Error('the page is not inside the shell page');
  const home = screen.getByRole('link', { name: 'Go to Home' });
  const bounds = card.getBoundingClientRect();
  expect(heading.getBoundingClientRect().top).toBeGreaterThanOrEqual(bounds.top);
  expect(home.getBoundingClientRect().bottom).toBeGreaterThan(bounds.bottom);

  const scrolled = new Promise((resolve) => {
    card.addEventListener('scrollend', resolve, { once: true });
  });
  await userEvent.wheel(card, { delta: { y: card.scrollHeight } });
  await scrolled;

  expect(home.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    card.getBoundingClientRect().bottom,
  );
});

test('a refusal naming a long path wraps inside the page about a brain that could not open instead of running past its column', async () => {
  const longPath = `/Users/ada/${'abcdefghij'.repeat(30)}/.openknowledge/local/brain.json`;
  const refusal = `The brain for /Users/ada/notes was made by an earlier version of OpenKnowledge and can no longer be opened. To add the folder again as a new brain, delete ${longPath}, then open the folder again.`;
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    },
    answers: {
      open: async () => ({ kind: 'failed', failure: { kind: 'cannot-open', message: refusal } }),
    },
    prepare: signedOutThisComputer,
  });

  await screen.findByRole('heading', { name: "Couldn't open this brain" });
  const message = screen.getByText(refusal);
  const column = message.closest<HTMLElement>('[data-slot="empty-header"]');
  if (column === null) throw new Error('the message is not in the page column');

  expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
  expect(message.getBoundingClientRect().right).toBeLessThanOrEqual(
    column.getBoundingClientRect().right,
  );
});

test("a note window opens its brain without the shell's frame around it", async () => {
  const window = await openDesktopWindow({
    windowKind: 'note',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      destination: { kind: 'doc', path: storedDocumentPath('notes/plan.md') },
    },
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });

  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  await expect.poll(() => window.bridge.requests.open.length).toBe(1);
  expect(document.querySelector('[data-slot="shell-top-bar"]')).toBeNull();
  expect(document.querySelector('[data-slot="shell-sidebar-wrapper"]')).toBeNull();
  expect(window.bridge.requests.reports).toEqual([]);
});

test("a lone-file window starts at the lone file's route on its document and takes no start target", async () => {
  serveBrainToThePage();
  const window = await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: {
      origin: 'http://127.0.0.1:45123',
      documentName: 'plans/q4 review',
      fileName: 'q4 review.md',
      path: '/Users/ada/plans/q4 review.md',
    },
    prepare: signedOutThisComputer,
  });

  await window.shownAt('/lone_file');
  expect(desktopWindowRouter().state.location.hash).toBe('/plans/q4 review.md');
  expect(window.bridge.requests.startTargetTaken).toBe(0);
  expect(document.querySelector('[data-slot="shell-top-bar"]')).toBeNull();
  expect(window.bridge.requests.reports).toEqual([]);
});

test('a terminal window runs only its terminal page: it reads its sessions and takes no start target', async () => {
  const window = openTerminalWindow();

  await waitFor(() => expect(window.sessionListReads()).toBe(1));
  expect(window.bridge.requests.startTargetTaken).toBe(0);
  expect(window.bridge.requests.reports).toEqual([]);
  expect(document.querySelector('[data-slot="shell-top-bar"]')).toBeNull();
});

test.each(['could-not-start', 'shutdown-unconfirmed'] as const)(
  'a main window opened while the background process is %s waits at the doorway with no sign-in, and lands once Try again starts it',
  async (status) => {
    const startBackgroundProcess = vi.fn(async () => null);
    let endpoint: LocalEndpointStandIn | undefined;
    const window = await openDesktopWindow({
      windowKind: 'main',
      prepare: (standIn) => {
        endpoint = standIn;
        signedOutThisComputer(standIn);
        standIn.holdNoneYet();
        standIn.setBackgroundHostStatus(status);
      },
      startBackgroundProcess,
    });

    const page = (
      await screen.findByText("Can't open a brain on this computer right now")
    ).closest<HTMLElement>('[role="alert"]');
    if (page === null) throw new Error('The page that says brains cannot be opened is no alert.');
    expect(desktopWindowRouter().state.location.pathname).toBe('/');
    expect(within(page).queryByRole('button', { name: 'Sign in' })).toBeNull();
    await expect
      .poll(() =>
        screen.queryByText("OpenKnowledge can't open a brain on this computer right now."),
      )
      .toBeNull();

    await userEvent.click(within(page).getByRole('button', { name: 'Try again' }));
    expect(startBackgroundProcess).toHaveBeenCalledTimes(1);

    endpoint?.setBackgroundHostStatus('running');
    endpoint?.serve();

    await window.shownAt('/this-device/');
    await expect
      .poll(() =>
        screen.queryByText("OpenKnowledge can't open a brain on this computer right now."),
      )
      .toBeNull();
  },
);

test("a Try again that does not take leaves the doorway's page with no sign-in, and the window still lands once the background process runs", async () => {
  let endpoint: LocalEndpointStandIn | undefined;
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (standIn) => {
      endpoint = standIn;
      signedOutThisComputer(standIn);
      standIn.holdNoneYet();
      standIn.setBackgroundHostStatus('could-not-start');
    },
  });
  const title = "Can't open a brain on this computer right now";
  await screen.findByText(title);

  endpoint?.setBackgroundHostStatus('connecting');
  await expect.poll(() => desktopWindowRouter().state.isLoading).toBe(true);
  endpoint?.setBackgroundHostStatus('could-not-start');
  await expect.poll(() => desktopWindowRouter().state.isLoading).toBe(false);

  const page = (await screen.findByText(title)).closest<HTMLElement>('[role="alert"]');
  if (page === null) throw new Error('The page that says brains cannot be opened is no alert.');
  expect(within(page).queryByRole('button', { name: 'Sign in' })).toBeNull();
  expect(desktopWindowRouter().state.location.pathname).toBe('/');

  endpoint?.setBackgroundHostStatus('running');
  endpoint?.serve();
  await window.shownAt('/this-device/');
});

test("File, Open Folder answered with the background process needing the person, while the doorway's page says so, leaves no toast once the window lands", async () => {
  let endpoint: LocalEndpointStandIn | undefined;
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: {
      openFolder: async () => ({
        kind: 'failed',
        failure: { kind: 'background-process-needs-you' },
      }),
    },
    prepare: (standIn) => {
      endpoint = standIn;
      signedOutThisComputer(standIn);
      standIn.holdNoneYet();
      standIn.setBackgroundHostStatus('could-not-start');
    },
  });
  await screen.findByText("Can't open a brain on this computer right now");
  await expect
    .poll(() => screen.queryByText("OpenKnowledge can't open a brain on this computer right now."))
    .toBeNull();

  window.sendMenuAction('open-folder');
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));
  expect(window.bridge.requests.openFolder).toHaveLength(1);
  await new Promise((resolve) => setTimeout(resolve, 0));

  endpoint?.setBackgroundHostStatus('running');
  endpoint?.serve();
  await window.shownAt('/this-device/');
  expect(
    screen.queryByText("OpenKnowledge can't open a brain on this computer right now."),
  ).toBeNull();
});

test('a local brain asked for while the background process is already down shows its own recovery page, whose Go to Home leads to This Mac Home', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    },
    answers: {
      open: async () => ({ kind: 'failed', failure: { kind: 'background-process-needs-you' } }),
    },
    prepare: (standIn) => {
      signedOutThisComputer(standIn);
      standIn.setBackgroundHostStatus('could-not-start');
    },
  });

  const page = (
    await screen.findByRole('heading', { name: "Can't open a brain on this computer right now" })
  ).closest<HTMLElement>('[role="alert"]');
  if (page === null) throw new Error("The brain's recovery page is no alert.");
  expect(window.bridge.requests.open).toHaveLength(1);

  await userEvent.click(within(page).getByRole('button', { name: 'Go to Home' }));
  await window.shownAt('/this-device/');
  const home = within(await screen.findByRole('main'));
  expect(
    await home.findByRole('heading', {
      name: "Can't open a brain on this computer right now",
    }),
  ).toBeVisible();
  expect(home.queryByRole('button', { name: 'Go to Home' })).toBeNull();
});

test('a local brain that cannot open and This Mac Home each show one recovery page', async ({
  signal,
}) => {
  const notice = "OpenKnowledge can't open a brain on this computer right now.";
  const opening = Promise.withResolvers<BrainOpenAnswer>();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    },
    answers: {
      open: () => opening.promise,
    },
    prepare: (standIn) => {
      signedOutThisComputer(standIn);
      standIn.setBackgroundHostStatus('running');
    },
  });

  await waitFor(() => expect(window.bridge.requests.open).toHaveLength(1));
  useControlledTime();
  await act(async () => window.endpoint.setBackgroundHostStatus('could-not-start'));
  expect(shownNotices()).toContainEqual(expect.objectContaining({ title: notice }));

  await act(async () =>
    opening.resolve({ kind: 'failed', failure: { kind: 'background-process-needs-you' } }),
  );
  expect(
    screen.getByRole('heading', { name: "Can't open a brain on this computer right now" }),
  ).toBeVisible();
  const attachments = recordNoticeAttachments();
  await framesPassed(signal);
  await act(() => vi.runOnlyPendingTimersAsync());
  vi.useRealTimers();

  await expect.poll(() => screen.queryByText(notice)).toBeNull();
  expect(attachments()).not.toContain(notice);
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Go to Home' }));
  await window.shownAt('/this-device/');
  const home = within(await screen.findByRole('main'));
  expect(
    await home.findByRole('heading', {
      name: "Can't open a brain on this computer right now",
    }),
  ).toBeVisible();
  expect(home.queryByRole('button', { name: 'Go to Home' })).toBeNull();
  expect(
    screen.queryByText("OpenKnowledge can't open a brain on this computer right now."),
  ).toBeNull();
});

test('the outage message File, Open Folder showed on a working Home gives way to its recovery page and stays gone after the background process recovers', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/this-device/',
    answers: {
      openFolder: () => ({ kind: 'failed', failure: { kind: 'background-process-needs-you' } }),
    },
    prepare: (standIn) => {
      signedOutThisComputer(standIn);
      standIn.setBackgroundHostStatus('running');
    },
  });
  await window.shownAt('/this-device/');
  const attachments = recordNoticeAttachments();

  window.sendMenuAction('open-folder');
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));
  expect(
    await screen.findByText("OpenKnowledge can't open a brain on this computer right now."),
  ).toBeVisible();
  expect(attachments()).toEqual(["OpenKnowledge can't open a brain on this computer right now."]);

  act(() => window.endpoint.setBackgroundHostStatus('could-not-start'));
  expect(
    await screen.findByRole('heading', { name: "Can't open a brain on this computer right now" }),
  ).toBeVisible();
  await expect
    .poll(() => screen.queryByText("OpenKnowledge can't open a brain on this computer right now."))
    .toBeNull();

  act(() => window.endpoint.setBackgroundHostStatus('running'));
  await expect
    .poll(() =>
      screen.queryByRole('heading', { name: "Can't open a brain on this computer right now" }),
    )
    .toBeNull();
  expect(
    screen.queryByText("OpenKnowledge can't open a brain on this computer right now."),
  ).toBeNull();
});

test.each([
  ['failed', "Couldn't log in to OpenKnowledge. Try again."],
  ['not-signed-in', null],
] as const)("a sign-in from This Mac's Home that answers %s shows %s", async (kind, notice) => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { signIn: async () => ({ kind }) },
    prepare: signedOutThisComputer,
  });
  await window.shownAt('/this-device/');

  const tray = screen.getByRole('region', { name: 'Notifications' });
  const events = recordLiveRegions();
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  await expect.poll(() => window.bridge.requests.signIn.length).toBe(1);

  if (notice === null) {
    await expect.poll(() => screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.queryByText("Couldn't log in to OpenKnowledge.", { exact: false })).toBeNull();
  } else {
    const card = await within(tray).findByRole('dialog', { name: notice });
    expect(within(card).getByRole('button', { name: 'Close toast' })).toBeVisible();
    expect(shownNotices()).toEqual([{ type: 'error', title: notice, description: null }]);
    const publications = events().filter(
      ({ kind, state }) => kind === 'write' && state.exposed && state.text.includes(notice),
    );
    expect(publications.map(({ element }) => element)).toEqual([tray]);
    expect(desktopWindowRouter().state.location.pathname).toBe('/this-device/');
  }
});

test.each([
  [
    'converted',
    'This brain moved to the cloud',
    "It's in a cloud workspace now, so it no longer opens as a local brain on this computer.",
  ],
  [
    'converting',
    'This brain is moving to the cloud',
    "It can't start as a local brain right now. Cloud brain: https://cloud.example/projects/0195ca00-0000-7000-8000-000000000001. Wait for the move to finish in the OpenKnowledge app, or stop the move there.",
  ],
] as const)(
  'a local brain whose move to the cloud is %s says so and what to do',
  async (state, title, body) => {
    await openDesktopWindow({
      windowKind: 'main',
      startTarget: {
        kind: 'brain',
        brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      },
      answers: {
        open: async () => ({
          kind: 'failed',
          failure: {
            kind: 'moved-to-cloud',
            conversion: {
              state,
              projectUrl: 'https://cloud.example/projects/0195ca00-0000-7000-8000-000000000001',
            },
          },
        }),
      },
      prepare: signedOutThisComputer,
    });

    expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
    expect(await screen.findByText(body)).toBeTruthy();
  },
);

test('File, Open Folder in a main window asks main for a folder and goes to the brain it opened', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: {
      openFolder: (request) =>
        request.selection === undefined
          ? { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'ordinary-notes' }
          : { kind: 'ready', origin: 'http://127.0.0.1:45123', brainId: LOCAL_BRAIN.brainId },
      open: () => new Promise(() => {}),
    },
    prepare: signedOutThisComputer,
  });
  await window.shownAt('/this-device/');

  window.sendMenuAction('open-folder');
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));

  const dialog = await screen.findByRole('dialog', { name: 'Open a folder' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Open folder' }));
  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  expect(window.bridge.requests.openFolder.at(-1)?.selection).toEqual({ id: 'ordinary-notes' });
});

test('a person who never signed in sees the signed-out sidebar beside a local brain, with no account error', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });

  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));

  expect(await screen.findByRole('button', { name: 'This Mac. Switch workspace' })).toBeTruthy();
  expect(screen.queryByText("Couldn't load account details.")).toBeNull();
});

const ATLAS: LocalListedBrain = {
  id: BRAIN_ID,
  name: 'Atlas',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Users/ada/Documents/Atlas',
  availability: { kind: 'available' },
};

test('a target that arrives later moves the window to that brain', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });
  await window.shownAt('/this-device/');

  window.bridge.sendTarget({ kind: 'brain', brain: LOCAL_BRAIN });

  await window.shownAt(`/this-device/${BRAIN_ID}/`);
  await expect.poll(() => window.bridge.requests.open.length).toBe(1);
});

test('a folder link to a document in the opening device brain keeps its import in progress', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });
  await expect.poll(() => window.bridge.requests.open.length).toBe(1);
  const [{ waiterId }] = window.bridge.requests.open;
  const progress = (done: number) =>
    window.bridge.sendOpenEvent({
      kind: 'progress',
      waiterId,
      progress: { phase: 'importing', done, total: 10 },
    });
  progress(3);
  expect(await screen.findByText('Reading documents: 3 / 10')).toBeVisible();

  window.bridge.sendTarget({
    kind: 'brain',
    brain: LOCAL_BRAIN,
    destination: { kind: 'doc', path: storedDocumentPath('notes/plan.md') },
  });
  await expect.poll(() => window.router.state.resolvedLocation?.hash).toBe('/notes/plan.md');
  progress(4);

  expect(await screen.findByText('Reading documents: 4 / 10')).toBeVisible();
});

test('a ready local brain shows its stored name in the window title', async () => {
  const opening = Promise.withResolvers<BrainOpenAnswer>();
  serveBrainToThePage();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: `/this-device/${BRAIN_ID}/`,
    answers: { open: () => opening.promise, recentBrains: () => [] },
    prepare: (endpoint) => {
      serveDeviceBrain(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          {
            ...OPENED_EARLIER,
            id: BRAIN_ID,
            folder: '/Users/ada/Documents/Notes',
            name: 'Field notebook',
          },
        ],
        nextCursor: null,
      }));
    },
  });

  await waitFor(() =>
    expect(opened.bridge.requests.reports.at(-1)?.view).toMatchObject({
      kind: 'brain',
      name: 'Field notebook',
    }),
  );
  expect(document.title).toBe('OpenKnowledge');
  opening.resolve({ kind: 'ready', origin: BRAIN_SERVER });
  expect(await screen.findByRole('button', { name: 'New file' })).toBeVisible();
  await waitFor(() => expect(document.title).toBe('Field notebook · OpenKnowledge'));
});

test('recovering a move reopens the mounted device brain and ignores its superseded open answer', async () => {
  serveBrainToThePage();
  const stale = Promise.withResolvers<BrainOpenAnswer>();
  const open = vi
    .fn<() => Promise<BrainOpenAnswer>>()
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue({ kind: 'ready', origin: BRAIN_SERVER });
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open, recentBrains: () => [] },
    prepare: serveDeviceBrain,
  });
  await expect.poll(() => window.bridge.requests.open.length).toBe(1);
  const [{ waiterId }] = window.bridge.requests.open;
  window.bridge.sendTarget({ kind: 'brain', brain: LOCAL_BRAIN, reopenAfterMove: true });
  await screen.findByRole('button', { name: 'New file' });
  expect(window.bridge.requests.leave).toContainEqual({ waiterId });
  await act(async () => {
    stale.resolve({ kind: 'failed', failure: { kind: 'folder-not-found', folder: '/former' } });
    await stale.promise;
  });
  expect(getShownBrain()).toMatchObject({
    kind: 'local',
    brain: LOCAL_BRAIN,
    server: BRAIN_SERVER,
  });
  expect(screen.getByRole('button', { name: 'New file' })).toBeVisible();
});

test('recovering a move from a ready page reopens the server even if it keeps the same address', async () => {
  serveBrainToThePage();
  const next = Promise.withResolvers<BrainOpenAnswer>();
  const open = vi
    .fn<() => Promise<BrainOpenAnswer>>()
    .mockResolvedValueOnce({ kind: 'ready', origin: BRAIN_SERVER })
    .mockReturnValue(next.promise);
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open, recentBrains: () => [] },
    prepare: serveDeviceBrain,
  });
  await screen.findByRole('button', { name: 'New file' });
  const generation = getBrainScopeGeneration();
  window.bridge.sendTarget({ kind: 'brain', brain: LOCAL_BRAIN, reopenAfterMove: true });
  await expect.poll(() => window.bridge.requests.open.length).toBe(2);
  expect(getShownBrain()).toBeNull();

  next.resolve({ kind: 'ready', origin: BRAIN_SERVER });
  expect(await screen.findByRole('button', { name: 'New file' })).toBeVisible();
  expect(getShownBrain()).toMatchObject({
    kind: 'local',
    brain: LOCAL_BRAIN,
    server: BRAIN_SERVER,
  });
  expect(getBrainScopeGeneration()).toBeGreaterThan(generation);
});

test("a brain whose folder is gone shows the missing-folder page, and opening it from Home focuses that page's heading", async () => {
  await openDesktopWindow({
    windowKind: 'main',
    answers: {
      open: async () => ({
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: '/Users/ada/Documents/Atlas' },
      }),
    },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({ items: [ATLAS], nextCursor: null }));
    },
  });

  await userEvent.click(await screen.findByRole('link', { name: 'Atlas' }));

  const heading = await screen.findByRole('heading', {
    name: "Couldn't find the folder for Atlas",
  });
  await expect.poll(() => document.activeElement).toBe(heading);
});

test("a first import shows its progress until the person cancels, and Cancel goes to This Mac's Home", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: () => new Promise(() => {}) },
    prepare: signedOutThisComputer,
  });
  await expect.poll(() => window.bridge.requests.open.length).toBe(1);
  const [{ waiterId }] = window.bridge.requests.open;

  window.bridge.sendOpenEvent({
    kind: 'progress',
    waiterId,
    progress: { phase: 'importing', done: 3, total: 10 },
  });
  expect(await screen.findByText('Reading documents: 3 / 10')).toBeTruthy();

  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  await window.shownAt('/this-device/');
  expect(window.bridge.requests.cancel.map((request) => request.waiterId)).toEqual([waiterId]);
});

test.each([
  ["This Mac's Home", { kind: 'home', place: { host: 'device' } }],
  ['a local brain', { kind: 'brain', brain: LOCAL_BRAIN }],
] as const)(
  'a window started at %s already knows from this computer who is signed in when it first draws',
  async (_place, startTarget) => {
    await openDesktopWindow({
      windowKind: 'main',
      startTarget,
      answers: { open: () => new Promise(() => {}) },
      prepare: signedOutThisComputer,
    });

    expect(queryClient.getQueryState(signedInSessionQueryOptions().queryKey)?.data).toEqual({
      status: 'signed-out',
    });
  },
);

test('a lone-file window already knows from this computer who is signed in when it first draws', async () => {
  await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: {
      origin: 'http://127.0.0.1:45123',
      documentName: 'notes',
      fileName: 'notes.md',
      path: '/Users/ada/notes.md',
    },
    prepare: signedOutThisComputer,
  });

  expect(queryClient.getQueryState(signedInSessionQueryOptions().queryKey)?.data).toEqual({
    status: 'signed-out',
  });
});

const MEMBER_WORKSPACE = {
  id: 'ws_northwind',
  name: 'Northwind',
  alias: 'northwind',
  description: '',
  role: 'member',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
  capabilities: {
    ...workspaceCapabilities(
      workspaceCapabilityInputs({
        permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
      }),
    ).capabilities,
    leave: { allowed: true, reasons: [] },
  },
} as const;

test("a main window started at a workspace its account belongs to lands in that workspace when the page's first render mounts its session readers twice", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    strictMode: true,
    startAddress: `/~/workspaces/${MEMBER_WORKSPACE.id}`,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () => ({
        items: [MEMBER_WORKSPACE],
        nextCursor: null,
      }));
      endpoint.answerCloud('workspaces.get', () => MEMBER_WORKSPACE);
      endpoint.answerCloud('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt(`/${MEMBER_WORKSPACE.alias}`);
});
