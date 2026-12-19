import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_DESKTOP } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import type {
  SignOutPending,
  WindowTarget,
  WindowView,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import {
  type BrainFileAdmission,
  judgeBrainFile,
} from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type AppWindowId,
  type AppWindowSender,
  createAppWindowRegistry,
} from '../app-windows/registry.ts';
import { dispatchMenuCommand, type MenuCommandLanding } from '../menu-dispatch-command.ts';
import { type AppState, emptyState, recordRecentBrain, setSavedWindows } from '../state-store.ts';
import { registerProtocolHandler } from '../url-scheme.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import type { AccountSignOutOutcome, BackgroundProcessState } from './account-relay.ts';
import { installLanding, NotAnAppWindowError } from './install.ts';
import {
  APP_ADDRESS,
  type PageWindow,
  pageWindow,
  type WindowEvent,
} from './landing.test-helper.ts';
import {
  brainId,
  ACCOUNT as CLOUD_ACCOUNT,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
  workspace,
} from './references.test-helper.ts';

const LANDING = 'ok:landing:dispatch';
const ACCOUNT = 'ok:account:dispatch';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const THIS_COMPUTER_HOME: WindowView = { kind: 'home', place: { host: 'device' } };

type Handler = (event: AppWindowSender, raw: unknown) => Promise<unknown>;

interface InstallRigOptions {
  readonly initial?: AppState;
  readonly origin?: string | null;
  readonly backgroundProcess?: BackgroundProcessState;
  readonly signOut?: AccountSignOutOutcome;
  readonly pendingUploads?: SignOutPending;
  readonly owners?: Readonly<Record<string, Promise<FolderOwnerLookup>>>;
  readonly loneFileOpening?: Promise<void>;
  readonly folders?: Readonly<Record<string, string>>;
  readonly synced?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly reportBug?: (window: AppWindowId) => void;
  readonly signIn?: (window: AppWindowId) => void;
}

function installRig(options: InstallRigOptions = {}) {
  let state = options.initial ?? emptyState();
  const events: WindowEvent[] = [];
  const { registry, add, closed } = createAppWindowRegistry<PageWindow>();
  const states = createShellWindowStates();
  const handlers = new Map<string, Handler>();
  const pages = new Map<number, PageWindow>();
  const opened: { id: AppWindowId; target: WindowTarget | null }[] = [];
  const loneFilesOpened: string[] = [];
  const refusedFiles: string[] = [];
  const verdicts: Promise<BrainFileAdmission>[] = [];
  let focusedWindow: AppWindowId | undefined;
  const ensured: string[] = [];
  const settled: string[] = [];
  let recentsChanged = 0;
  let nextId = 1;

  const openPage = (
    kind: 'main' | 'note' | 'lone-file' | 'terminal',
    target: WindowTarget | null,
  ) => {
    const page = pageWindow(nextId, events);
    nextId += 1;
    pages.set(page.id, page);
    return add(page, kind, target);
  };

  const landing = installLanding<AppWindowId>({
    ipc: {
      handle: (channel, listener) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel) => {
        handlers.delete(channel);
      },
    },
    registry,
    mainWindows: {
      open: (target) => {
        const { id } = openPage('main', target);
        opened.push({ id, target });
        return id;
      },
      boundsOf: () => null,
      bringToFront: () => undefined,
      focused: () => (focusedWindow === undefined ? undefined : registry.window(focusedWindow)),
    },
    loneFiles: {
      open: async (path) => {
        await options.loneFileOpening;
        openPage('lone-file', null);
        loneFilesOpened.push(path);
        return { kind: 'opened' };
      },
      saved: () => [],
    },
    noteWindows: { saved: () => [], restore: () => undefined },
    views: states,
    startBrainByFolder: () => undefined,
    locateBrainFolder: async (brain) => options.folders?.[brainKey(brain)] ?? null,
    lookupFolderOwner: (folder) => {
      const owner = options.owners?.[folder];
      if (owner === undefined)
        throw new Error(`the folder question was not expected for ${folder}`);
      return owner;
    },
    locateSyncedDocument: async (brainUrl, path) => {
      const relPath = options.synced?.[brainUrl]?.[path];
      return relPath === undefined
        ? { kind: 'refused', reason: 'not-in-folder' }
        : { kind: 'synced', folder: '', relPath, entry: 'file' };
    },
    state: {
      read: () => state,
      write: (next) => {
        state = next;
      },
    },
    account: {
      cloudOrigin: () => (options.origin === undefined ? CLOUD_SERVER : options.origin),
      frontDoor: {
        signIn: async (origin) => {
          ensured.push(origin);
          return { signedIn: true, replacedOtherTerminalAccount: false };
        },
        accountStatus: async () => 'signed-in',
      },
      signOutOrigin: async () => options.signOut ?? 'complete',
      backgroundProcess: {
        current: () => options.backgroundProcess ?? 'running',
        subscribe: () => () => undefined,
      },
      signOutUploads: {
        pending: async () => options.pendingUploads ?? { pending: 0, uploading: 0, online: false },
        settle: async (origin, choice) => {
          settled.push(`${origin} ${choice}`);
          return { uploadsKept: false };
        },
      },
    },
    links: {
      refuseCloudLink: () => undefined,
      judgeBrainFile: (brainFolder, file) => {
        const verdict = judgeBrainFile(brainFolder, file);
        verdicts.push(verdict);
        return verdict;
      },
      refuseFile: (path) => {
        refusedFiles.push(path);
      },
      signInAgents: () => true,
      reportBug: options.reportBug ?? (() => undefined),
      signIn: options.signIn ?? (() => undefined),
      revealApp: () => undefined,
    },
    onRecentsChanged: () => {
      recentsChanged += 1;
    },
    now: () => NOW,
    logger: { warn: () => undefined },
  });

  const id = (n: number) => n as AppWindowId;

  const senderOf = (page: PageWindow): AppWindowSender => ({
    sender: { id: page.webContents.id, mainFrame: { frameTreeNodeId: 1 } },
    senderFrame: { frameTreeNodeId: 1, url: page.url },
  });

  const handler = (channel: string): Handler => {
    const registered = handlers.get(channel);
    if (registered === undefined) throw new Error(`no handler on ${channel}`);
    return registered;
  };

  const ask = (window: number, channel: string, raw: unknown): Promise<unknown> => {
    const page = pages.get(window);
    if (page === undefined) throw new Error(`no window ${window}`);
    return handler(channel)(senderOf(page), raw);
  };

  const load = async (window: number): Promise<unknown> => {
    const page = pages.get(window);
    if (page === undefined) throw new Error(`no window ${window}`);
    page.url = APP_ADDRESS;
    return ask(window, LANDING, { kind: 'take-target' });
  };

  return {
    landing,
    id,
    ask,
    load,
    askAsStranger: (channel: string, raw: unknown) =>
      handler(channel)(
        {
          sender: { id: 999, mainFrame: { frameTreeNodeId: 1 } },
          senderFrame: { frameTreeNodeId: 1, url: APP_ADDRESS },
        },
        raw,
      ),
    report: (
      window: number,
      view: WindowView,
      toasts: ReturnType<typeof workspace> | null = null,
    ) => states.report(id(window), structuredClone({ view, toasts })),
    openPage,
    focus: (window: number) => states.focused(id(window)),
    setFocusedWindow: (window: AppWindowId) => {
      focusedWindow = window;
    },
    close: (window: number) => closed(id(window)),
    sentTo: (window: number) =>
      events.flatMap((event) =>
        event.kind === 'send' && event.id === window ? [event.target] : [],
      ),
    opened: () => opened.map(({ target }) => target),
    loneFilesOpened,
    refusedFiles,
    verdicts,
    ensured,
    settled,
    recentsChanged: () => recentsChanged,
    state: () => state,
  };
}

function remembered(state: AppState, brain: BrainIdentity, name: string): AppState {
  return recordRecentBrain(state, { brain, name, openedAt: NOW.toISOString() });
}

const brainTarget = (brain: BrainIdentity): WindowTarget => ({ kind: 'brain', brain });

describe("the landing and account requests answer only a registered window's own page", () => {
  test('a sender that is no registered window is refused on both channels, and nothing changes', async () => {
    const initial = remembered(emptyState(), cloudBrain(1), 'Wiki');
    const r = installRig({ initial });
    await expect(r.askAsStranger(LANDING, { kind: 'take-target' })).rejects.toBeInstanceOf(
      NotAnAppWindowError,
    );
    await expect(r.askAsStranger(ACCOUNT, { kind: 'sign-out' })).rejects.toBeInstanceOf(
      NotAnAppWindowError,
    );
    expect(r.opened()).toEqual([]);
    expect(r.state()).toEqual(initial);
  });
});

describe('saving the current reported placement', () => {
  test('Home after an acknowledged brain visit is saved without another landing decision', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.land(brainTarget(cloudBrain(1)));
    expect(r.sentTo(1)).toEqual([brainTarget(cloudBrain(1))]);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.saveWindows();
    expect(r.state().savedWindows).toEqual([
      { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: null },
    ]);
  });

  test('a Home report before the brain visit still preserves the pending target', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.land(brainTarget(cloudBrain(1)));
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.saveWindows();
    expect(r.state().savedWindows).toEqual([
      { kind: 'main', target: brainTarget(cloudBrain(1)), bounds: null },
    ]);
  });
});

describe("a window's landing requests", () => {
  test('take-target hands the window the target it was opened with, once', async () => {
    const r = installRig();
    r.landing.land(brainTarget(localBrain(1)));
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: brainTarget(localBrain(1)) });
    expect(await r.ask(1, LANDING, { kind: 'take-target' })).toEqual({
      kind: 'take-target',
      result: null,
    });
  });

  test('open-window opens a new window that starts at the brain and its destination, and leaves the asking window alone', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    const destination = { kind: 'doc', path: storedDocumentPath('goals.md') } as const;
    expect(
      await r.ask(1, LANDING, { kind: 'open-window', brain: localBrain(1), destination }),
    ).toEqual({ kind: 'open-window', result: null });
    expect(r.sentTo(1)).toEqual([]);
    expect(await r.load(2)).toEqual({
      kind: 'take-target',
      result: { kind: 'brain', brain: localBrain(1), destination },
    });
  });

  test('brain-deleted drops what main kept under that brain and refreshes the menu', async () => {
    const r = installRig({
      initial: remembered(remembered(emptyState(), localBrain(1), 'Plans'), localBrain(2), 'Notes'),
    });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, LANDING, { kind: 'brain-deleted', brain: localBrain(1) })).toEqual({
      kind: 'brain-deleted',
      result: null,
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([localBrain(2)]);
    expect(r.recentsChanged()).toBe(1);
  });
});

describe('the start', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test('restores the saved windows, then waits for links handed over at launch, and lands them by the window rule', async () => {
    const r = installRig({
      initial: setSavedWindows(emptyState(), [
        { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: null },
      ]),
    });
    const launchLinks = Promise.withResolvers<void>();
    let drained = false;
    const starting = r.landing.start({
      waitForLaunchLinks: () => launchLinks.promise,
      drainQueuedLinks: () => {
        drained = true;
        r.landing.routeLink({ kind: 'cloud-brain', brain: cloudBrain(1) });
      },
    });
    expect(r.opened()).toEqual([{ kind: 'home', place: { host: 'device' } }]);
    expect(drained).toBe(false);
    launchLinks.resolve();
    await starting;
    expect(drained).toBe(true);
    expect(r.opened()).toHaveLength(1);
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: brainTarget(cloudBrain(1)) });
  });

  test('opens one window with no target when nothing was restored and no link opened one', async () => {
    const r = installRig();
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    expect(r.opened()).toEqual([null]);
  });

  test('a report-problem link at a cold launch opens one window before asking it to report', async () => {
    const windowsAtReport: number[] = [];
    const r = installRig({ reportBug: () => windowsAtReport.push(r.opened().length) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'report-bug' }),
    });
    expect(r.opened()).toEqual([null]);
    expect(windowsAtReport).toEqual([1]);
  });

  test('a sign-in link at a cold launch opens one window before asking it to sign in', async () => {
    const windowsAtSignIn: number[] = [];
    const r = installRig({ signIn: () => windowsAtSignIn.push(r.opened().length) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'sign-in' }),
    });
    expect(r.opened()).toEqual([null]);
    expect(windowsAtSignIn).toEqual([1]);
  });

  test('a sign-in link while only a lone file is open opens a main window and signs in there, not in the file', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'todo.md');
    writeFileSync(file, '# Todo\n');
    const signedInWindows: AppWindowId[] = [];
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'lone-file', path: file, bounds: null }]),
      signIn: (window) => signedInWindows.push(window),
    });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'sign-in' }),
    });
    expect(r.loneFilesOpened).toEqual([file]);
    expect(r.opened()).toEqual([null]);
    expect(signedInWindows).toEqual([r.id(2)]);
  });

  test('a sign-in link with a pop-out terminal focused signs in from the main window', async () => {
    const signedInWindows: AppWindowId[] = [];
    const r = installRig({ signIn: (window) => signedInWindows.push(window) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    const terminal = r.openPage('terminal', null);
    r.setFocusedWindow(terminal.id);
    r.landing.routeLink({ kind: 'sign-in' });
    await vi.waitFor(() => expect(signedInWindows).toEqual([r.id(1)]));
    expect(r.opened()).toEqual([null]);
  });

  test('a sign-in link with no window focused goes to the main window used last, not the first one opened', async () => {
    const signedInWindows: AppWindowId[] = [];
    const r = installRig({ signIn: (window) => signedInWindows.push(window) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    r.openPage('main', null);
    r.report(1, THIS_COMPUTER_HOME);
    r.report(2, THIS_COMPUTER_HOME);
    r.focus(1);
    r.focus(2);
    r.landing.routeLink({ kind: 'sign-in' });
    await vi.waitFor(() => expect(signedInWindows).toEqual([r.id(2)]));
  });

  test('a report-problem link with a pop-out terminal focused reports from the main window', async () => {
    const reportedWindows: AppWindowId[] = [];
    const r = installRig({ reportBug: (window) => reportedWindows.push(window) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    const terminal = r.openPage('terminal', null);
    r.setFocusedWindow(terminal.id);
    r.landing.routeLink({ kind: 'report-bug' });
    await vi.waitFor(() => expect(reportedWindows).toEqual([r.id(1)]));
    expect(r.opened()).toEqual([null]);
  });

  test('a link still being routed is waited for before deciding to open a window', async () => {
    const owner = Promise.withResolvers<FolderOwnerLookup>();
    const r = installRig({ owners: { '/notes': owner.promise } });
    const starting = r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'folder', folder: '/notes' }),
    });
    await Promise.resolve();
    expect(r.opened()).toEqual([]);
    owner.resolve({
      kind: 'local-brain',
      projectId: brainId(1),
      folder: '/notes',
      asked: '/notes',
    });
    await starting;
    expect(r.opened()).toEqual([brainTarget(localBrain(1))]);
  });

  test.each([
    {
      answer: 'Open',
      approved: true,
      openedOnceAnswered: [],
      opened: [brainTarget(localBrain(1))],
    },
    { answer: 'Cancel', approved: false, openedOnceAnswered: [null], opened: [null] },
  ])(
    'a launch link waiting on the user to answer $answer lets the start finish, and the first window waits for the answer and for the link it lets open',
    async ({ approved, openedOnceAnswered, opened }) => {
      const answer = Promise.withResolvers<boolean>();
      const owner = Promise.withResolvers<FolderOwnerLookup>();
      const r = installRig({ owners: { '/notes': owner.promise } });
      let started = false;
      const starting = r.landing
        .start({
          waitForLaunchLinks: async () => undefined,
          drainQueuedLinks: () => {
            r.landing.awaitLinkAnswer(answer.promise);
            void answer.promise.then((yes) => {
              if (yes) r.landing.routeLink({ kind: 'folder', folder: '/notes' });
            });
          },
        })
        .then(() => {
          started = true;
        });
      await vi.waitFor(() => expect(started).toBe(true));
      expect(r.opened()).toEqual([]);
      expect(r.landing.hasPendingLinkAnswer()).toBe(true);
      answer.resolve(approved);
      await vi.waitFor(() => expect(r.landing.hasPendingLinkAnswer()).toBe(false));
      expect(r.opened()).toEqual(openedOnceAnswered);
      owner.resolve({
        kind: 'local-brain',
        projectId: brainId(1),
        folder: '/notes',
        asked: '/notes',
      });
      await starting;
      await vi.waitFor(() => expect(r.opened()).toEqual(opened));
      expect(r.landing.hasPendingLinkAnswer()).toBe(false);
    },
  );

  test('a saved lone file that is still opening counts as a window, so no other window opens', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'todo.md');
    writeFileSync(file, '# Todo\n');
    const opening = Promise.withResolvers<void>();
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'lone-file', path: file, bounds: null }]),
      loneFileOpening: opening.promise,
    });
    const starting = r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    await Promise.resolve();
    expect(r.opened()).toEqual([]);
    opening.resolve();
    await starting;
    expect(r.loneFilesOpened).toEqual([file]);
    expect(r.opened()).toEqual([]);
  });

  test('a report-problem link at a cold launch waits for a saved lone file still opening, and reports once into it without opening another window', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'todo.md');
    writeFileSync(file, '# Todo\n');
    const opening = Promise.withResolvers<void>();
    const loneFilesAtReport: string[][] = [];
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'lone-file', path: file, bounds: null }]),
      loneFileOpening: opening.promise,
      reportBug: () => loneFilesAtReport.push([...r.loneFilesOpened]),
    });
    const starting = r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'report-bug' }),
    });
    await Promise.resolve();
    opening.resolve();
    await starting;
    expect(r.opened()).toEqual([]);
    expect(loneFilesAtReport).toEqual([[file]]);
  });
});

describe('signing in and out from a window', () => {
  test("a sign-in from any registered window goes to the account's front door", async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-in', signInId: 'attempt-1' })).toEqual({
      kind: 'sign-in',
      result: { kind: 'signed-in', replacedOtherTerminalAccount: false },
    });
    expect(r.ensured).toEqual([CLOUD_SERVER]);
  });

  test('closing the window ends its wait for a sign-in, before the front door is asked', async () => {
    const r = installRig({ backgroundProcess: 'starting' });
    r.landing.openNewWindow();
    await r.load(1);
    const answer = r.ask(1, ACCOUNT, { kind: 'sign-in', signInId: 'attempt-1' });
    r.close(1);
    expect(await answer).toEqual({ kind: 'sign-in', result: { kind: 'stopped-waiting' } });
    expect(r.ensured).toEqual([]);
  });

  test("a sign-out forgets that Cloud's recent brains and keeps this computer's", async () => {
    const r = installRig({
      initial: remembered(remembered(emptyState(), cloudBrain(1), 'Wiki'), localBrain(2), 'Notes'),
    });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-out' })).toEqual({
      kind: 'sign-out',
      result: { kind: 'signed-out', serverConfirmed: true, uploadsKept: false },
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([localBrain(2)]);
  });

  test("a window's sign-out reads main's count of files still uploading and hands main the person's choice, keeping them when it names none", async () => {
    const pendingUploads = { pending: 2, uploading: 1, online: true };
    const r = installRig({ pendingUploads });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-out-pending' })).toEqual({
      kind: 'sign-out-pending',
      result: pendingUploads,
    });
    await r.ask(1, ACCOUNT, { kind: 'sign-out', pending: 'discard' });
    await r.ask(1, ACCOUNT, { kind: 'sign-out' });
    expect(r.settled).toEqual([`${CLOUD_SERVER} discard`, `${CLOUD_SERVER} keep`]);
  });

  test('a sign-out the background process keeps on this computer forgets nothing', async () => {
    const initial = remembered(emptyState(), cloudBrain(1), 'Wiki');
    const r = installRig({ initial, signOut: 'kept-on-device' });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-out' })).toEqual({
      kind: 'sign-out',
      result: { kind: 'background-process-needs-you', uploadsKept: false },
    });
    expect(r.landing.recentBrains()).toEqual(initial.recentBrains);
  });
});

describe('the recent brains a page reads and lands', () => {
  test.each([null, 'https://elsewhere.test'])(
    'only accessible brains appear in menus and open with %s selected',
    async (origin) => {
      const initial = remembered(
        remembered(emptyState(), cloudBrain(1), 'Dormant'),
        localBrain(2),
        'Notes',
      );
      const r = installRig({ origin, initial });
      r.landing.openNewWindow();
      await r.load(1);
      expect(r.landing.recentBrains().map((row) => row.name)).toEqual(['Notes']);
      expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toMatchObject({
        result: [{ name: 'Notes' }],
      });
      await r.ask(1, LANDING, { kind: 'open-window', brain: cloudBrain(1) });
      expect(r.opened()).not.toContainEqual(brainTarget(cloudBrain(1)));
      expect(r.ensured).toEqual([]);
      r.landing.clearRecentBrains();
      expect(r.state().recentBrains.map((row) => row.name)).toEqual(['Dormant']);
    },
  );

  test('recent-brains answers the File menu list, newest first, with a local brain folder, and loses a Cloud brain at its sign-out', async () => {
    const r = installRig({ folders: { [brainKey(localBrain(1))]: '/notes/plans' } });
    r.landing.openNewWindow();
    r.landing.openNewWindow();
    await r.load(1);
    await r.load(2);
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    r.report(2, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: [
        { brain: cloudBrain(1), name: 'Wiki', folder: null },
        { brain: localBrain(1), name: 'Plans', folder: '/notes/plans' },
      ],
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([
      cloudBrain(1),
      localBrain(1),
    ]);
    await r.ask(1, ACCOUNT, { kind: 'sign-out' });
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: [{ brain: localBrain(1), name: 'Plans', folder: '/notes/plans' }],
    });
  });

  test('forget-recent drops the brain from the answer and the File menu list, and keeps its other records', async () => {
    const savedAtPlans = {
      kind: 'main',
      target: { kind: 'brain', brain: localBrain(1) },
      bounds: null,
    } as const;
    const r = installRig({
      initial: setSavedWindows(
        remembered(remembered(emptyState(), localBrain(1), 'Plans'), localBrain(2), 'Notes'),
        [savedAtPlans],
      ),
    });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, LANDING, { kind: 'forget-recent', brain: localBrain(1) })).toEqual({
      kind: 'forget-recent',
      result: null,
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([localBrain(2)]);
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: [{ brain: localBrain(2), name: 'Notes', folder: null }],
    });
    expect(r.recentsChanged()).toBe(1);
    expect(r.state().savedWindows).toEqual([savedAtPlans]);
  });

  test('land hands a target to the window the rule picks, not to the window that asked', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    r.landing.openNewWindow();
    await r.load(1);
    await r.load(2);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    r.report(2, THIS_COMPUTER_HOME);
    const thread: WindowTarget = {
      kind: 'brain',
      brain: cloudBrain(1),
      destination: { kind: 'thread', thread: 'thread_1' },
    };
    expect(await r.ask(2, LANDING, { kind: 'land', target: thread })).toEqual({
      kind: 'land',
      result: null,
    });
    expect(r.sentTo(1)).toEqual([thread]);
    expect(r.sentTo(2)).toEqual([]);
    expect(r.opened()).toEqual([null, null]);
  });
});

describe('a web address clicked in a window', () => {
  const path = '/acme/roadmap/~/plans/q3';
  const page: WindowTarget = { kind: 'cloud-page', server: CLOUD_ACCOUNT.server, path };
  const clickedIn = (window: number, newWindow = false, url = `${CLOUD_SERVER}${path}`) => ({
    url,
    webContentsId: 1000 + window,
    newWindow,
  });

  async function showingWiki() {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    return r;
  }

  test('that names a page of another brain takes the window it was clicked in there', async () => {
    const r = await showingWiki();
    expect(r.landing.followCloudPageLink(clickedIn(1))).toBe(true);
    expect(r.sentTo(1)).toEqual([page]);
    expect(r.opened()).toEqual([null]);
  });

  test('opens a window of its own when the click asked for one', async () => {
    const r = await showingWiki();
    expect(r.landing.followCloudPageLink(clickedIn(1, true))).toBe(true);
    expect(r.sentTo(1)).toEqual([]);
    expect(await r.load(2)).toEqual({ kind: 'take-target', result: page });
  });

  test('in a window that cannot show a brain, goes to the window that shows that brain', async () => {
    const r = await showingWiki();
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Roadmap', path: '/acme/roadmap' });
    const note = r.openPage('note', null);
    expect(r.landing.followCloudPageLink(clickedIn(Number(note.id)))).toBe(true);
    expect(r.sentTo(1)).toEqual([page]);
    expect(r.opened()).toEqual([null]);
  });

  test.each([
    'https://other.example/acme/roadmap/~/plans/q3',
    `${CLOUD_SERVER}/acme/~/settings/billing`,
    `${CLOUD_SERVER}/auth/authorize`,
    'https://github.com/inkeep/openknowledge',
  ])('%s is left to the browser', async (url) => {
    const r = await showingWiki();
    expect(r.landing.followCloudPageLink(clickedIn(1, false, url))).toBe(false);
    expect(r.landing.followCloudPageLink(clickedIn(1, true, url))).toBe(false);
    expect(r.sentTo(1)).toEqual([]);
    expect(r.opened()).toEqual([null]);
  });
});

describe('a web address the window rule hands on', () => {
  const page = (path: string): WindowTarget => ({
    kind: 'cloud-page',
    server: CLOUD_ACCOUNT.server,
    path,
  });
  const handedFrom = (window: number, path: string) => ({
    url: `${CLOUD_SERVER}${path}`,
    webContentsId: 1000 + window,
  });

  async function showingWiki() {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    return r;
  }

  test('lands a page in the window it came from', async () => {
    const r = await showingWiki();
    expect(r.landing.followWindowRuleLink(handedFrom(1, '/acme/roadmap/~/plan'))).toBe(true);
    expect(r.sentTo(1)).toEqual([page('/acme/roadmap/~/plan')]);
    expect(r.opened()).toEqual([null]);
  });

  test('opens no window for a burst of pages from a note pop-out that no window shows', async () => {
    const r = await showingWiki();
    const note = r.openPage('note', null);
    for (let call = 0; call < 50; call += 1) {
      expect(
        r.landing.followWindowRuleLink(handedFrom(Number(note.id), `/acme/made-up-${call}/~/p`)),
      ).toBe(true);
    }
    expect(r.opened()).toEqual([null]);
  });

  test('opens no window for a page from a window that has closed', async () => {
    const r = await showingWiki();
    r.close(1);
    expect(r.landing.followWindowRuleLink(handedFrom(1, '/acme/roadmap/~/plan'))).toBe(true);
    expect(r.opened()).toEqual([null]);
  });

  test.each([
    'https://other.example/acme/roadmap/~/plans/q3',
    'https://github.com/inkeep/openknowledge',
  ])('leaves %s to the system', async (url) => {
    const r = await showingWiki();
    expect(r.landing.followWindowRuleLink({ url, webContentsId: 1001 })).toBe(false);
    expect(r.sentTo(1)).toEqual([]);
    expect(r.opened()).toEqual([null]);
  });
});

describe('a Markdown file opened for a link from a single-file window', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test('opens alone in its own window and answers opened', async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'packing-list.md');
    writeFileSync(file, '# Packing list\n');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    expect(await r.landing.openMarkdownFile(file)).toEqual({ kind: 'opened' });
    expect(r.loneFilesOpened).toEqual([file]);
  });

  test('a missing file answers refused without the dialog a handed-over file shows', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const missing = join(root, 'deleted.md');
    const r = installRig();
    expect(await r.landing.openMarkdownFile(missing)).toEqual({
      kind: 'not-opened',
      reason: 'refused',
    });
    expect(r.refusedFiles).toEqual([]);
    r.landing.routeLink({ kind: 'file', path: missing });
    await vi.waitFor(() => expect(r.refusedFiles).toEqual([missing]));
    expect(r.loneFilesOpened).toEqual([]);
  });
});

describe('a file handed to the app that its brain ignores', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test('in a folder marked as a brain that this computer has not recorded, is refused with the dialog, and nothing opens', async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    mkdirSync(join(root, '.openknowledge'));
    writeFileSync(join(root, '.openknowledge', 'config.yml'), 'validation:\n  links: off\n');
    const worktreeDocs = join(root, '.worktrees', 'feature', 'docs');
    mkdirSync(worktreeDocs, { recursive: true });
    writeFileSync(join(root, '.worktrees', '.gitignore'), '*\n');
    const file = join(worktreeDocs, 'sequence.md');
    writeFileSync(file, '# Sequence\n');
    const r = installRig({
      owners: { [worktreeDocs]: Promise.resolve({ kind: 'untied', asked: worktreeDocs }) },
    });
    r.landing.routeLink({ kind: 'file', path: file });
    await vi.waitFor(() => expect(r.verdicts).toHaveLength(1));
    await expect(Promise.all(r.verdicts)).resolves.toEqual([{ kind: 'ignored', by: 'built-in' }]);
    await vi.waitFor(() => expect(r.refusedFiles).toEqual([file]));
    expect(r.loneFilesOpened).toEqual([]);
    expect(r.opened()).toEqual([]);
  });
});

describe('a recent file chosen from the drawn File menu', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const localWindowListing = (...paths: string[]) => ({
    localFs: true,
    recentFiles: paths.map((path) => ({ path })),
  });

  const routedThrough = (r: ReturnType<typeof installRig>) => {
    const routed: string[] = [];
    const landing: MenuCommandLanding<{ readonly id: number }> = {
      openSettings: (sender, section) => r.landing.openSettings(sender, section),
      routeLink: (link) => {
        routed.push(link.path);
        r.landing.routeLink(link);
      },
    };
    return { routed, landing };
  };

  const writtenFiles = (...names: string[]) => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    return names.map((name) => {
      const file = join(root, name);
      writeFileSync(file, `# ${name}\n`);
      return file;
    });
  };

  test('opens alone in its own window', async () => {
    const [file] = writtenFiles('packing-list.md');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    const runCommand = vi.fn();

    dispatchMenuCommand(
      { kind: 'command', command: 'open-recent-file', path: file },
      { id: 1 },
      r.landing,
      runCommand,
      () => localWindowListing(file),
    );

    await vi.waitFor(() => expect(r.loneFilesOpened).toEqual([file]));
    expect(r.refusedFiles).toEqual([]);
    expect(runCommand).not.toHaveBeenCalled();
  });

  test('that no longer exists shows why it cannot be opened', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const missing = join(root, 'deleted.md');
    const r = installRig();

    dispatchMenuCommand(
      { kind: 'command', command: 'open-recent-file', path: missing },
      { id: 1 },
      r.landing,
      vi.fn(),
      () => localWindowListing(missing),
    );

    await vi.waitFor(() => expect(r.refusedFiles).toEqual([missing]));
    expect(r.loneFilesOpened).toEqual([]);
  });

  test('a path that is not among the recent files opens nothing', async () => {
    const [unlisted, listed] = writtenFiles('unlisted.md', 'listed.md');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    const { routed, landing } = routedThrough(r);

    for (const path of [unlisted, listed])
      dispatchMenuCommand(
        { kind: 'command', command: 'open-recent-file', path },
        { id: 1 },
        landing,
        vi.fn(),
        () => localWindowListing(listed),
      );

    await vi.waitFor(() => expect(r.loneFilesOpened).toContain(listed));
    expect(routed).toEqual([listed]);
    expect(r.loneFilesOpened).toEqual([listed]);
    expect(r.refusedFiles).toEqual([]);
  });

  test('a window without local files opens no recent file', async () => {
    const [file] = writtenFiles('packing-list.md');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    const { routed, landing } = routedThrough(r);
    const request = { kind: 'command', command: 'open-recent-file', path: file } as const;

    dispatchMenuCommand(request, { id: 1 }, landing, vi.fn(), () => ({
      localFs: false,
      recentFiles: [{ path: file }],
    }));
    dispatchMenuCommand(request, { id: 2 }, landing, vi.fn(), () => localWindowListing(file));

    await vi.waitFor(() => expect(r.loneFilesOpened).toContain(file));
    expect(routed).toEqual([file]);
    expect(r.loneFilesOpened).toEqual([file]);
  });
});

describe('a Markdown file in a folder synced with a Cloud brain', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const wiki = `${CLOUD_SERVER}/brains/${brainId(2)}`;
  const syncedFile = () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    mkdirSync(join(root, 'plans'));
    const file = join(root, 'plans', 'q3.md');
    writeFileSync(file, '# Q3\n');
    const r = installRig({
      owners: {
        [join(root, 'plans')]: Promise.resolve({
          kind: 'cloud-folder',
          projectUrl: wiki,
          folder: root,
          asked: join(root, 'plans'),
        }),
      },
      synced: { [wiki]: { 'plans/q3.md': 'plans/q3.md' } },
    });
    return { r, file };
  };

  test('lands on that brain at the page when folder sync holds the file', async () => {
    const { r, file } = syncedFile();
    expect(await r.landing.openMarkdownFile(file)).toEqual({ kind: 'opened' });
    expect(r.opened()).toEqual([
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ]);
    expect(r.loneFilesOpened).toEqual([]);
  });
});

describe('a link a second running instance hands over', () => {
  test.each(['win32', 'linux'] as const)(
    'on %s, after the start has drained, it lands by the window rule',
    async (platform) => {
      const r = installRig();
      const app = new EventEmitter();
      const ready = Promise.withResolvers<void>();
      const protocol = registerProtocolHandler({
        app: {
          on: app.on.bind(app),
          whenReady: () => ready.promise,
          isPackaged: true,
          setAsDefaultProtocolClient: () => true,
          removeAsDefaultProtocolClient: () => true,
        },
        registerWithOperatingSystem: false,
        protocolScheme: CLOUD_DESKTOP.protocolScheme,
        cloudProjects: true,
        routeLink: (link) => r.landing.routeLink(link),
        getInitialArgv: () => ['OpenKnowledge.exe'],
        platform,
        setTimeout: () => undefined,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      });
      ready.resolve();
      await r.landing.start({
        waitForLaunchLinks: () => protocol.waitForUrlLaunchSettled(),
        drainQueuedLinks: () => protocol.drainQueuedUrls(),
      });
      r.landing.openNewWindow();
      await r.load(1);
      await r.load(2);
      r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
      r.report(2, THIS_COMPUTER_HOME);
      const brainUrl = `${CLOUD_SERVER}/brains/${brainId(1)}`;
      app.emit('second-instance', {}, [
        'OpenKnowledge.exe',
        `${CLOUD_DESKTOP.protocolScheme}://open?brain=${encodeURIComponent(brainUrl)}&path=plans.md`,
      ]);
      await vi.waitFor(() =>
        expect(r.sentTo(1)).toEqual([
          {
            kind: 'brain',
            brain: cloudBrain(1),
            destination: { kind: 'doc', path: storedDocumentPath('plans.md') },
          },
        ]),
      );
      expect(r.sentTo(2)).toEqual([]);
      expect(r.opened()).toEqual([null, null]);
    },
  );
});

describe('what windows report through the window states', () => {
  test('a Home window handed a brain stays headed there when only its toasts place changes, so a click for another brain opens its own window', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.land(brainTarget(localBrain(1)));
    r.report(1, THIS_COMPUTER_HOME, workspace('ws_one'));
    r.landing.land(brainTarget(localBrain(2)));
    expect(r.sentTo(1)).toEqual([brainTarget(localBrain(1))]);
    expect(r.opened()).toEqual([null, brainTarget(localBrain(2))]);
  });

  test('a brain a window reports by name is listed among the recent brains, and choosing it brings that window to it', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    expect(r.landing.recentBrains()).toEqual([
      { brain: cloudBrain(1), name: 'Wiki', openedAt: NOW.toISOString() },
    ]);
    r.landing.openRecentBrain(cloudBrain(1));
    expect(r.sentTo(1)).toEqual([brainTarget(cloudBrain(1))]);
    expect(r.opened()).toEqual([null]);
  });

  test.each([
    { kind: 'note', asks: true, focused: 'main', destination: 'focused main' },
    { kind: 'lone-file', asks: false, focused: 'asker', destination: 'most recent main' },
    { kind: 'lone-file', asks: true, focused: 'asker', destination: 'most recent main' },
    { kind: 'main', asks: true, focused: 'main', destination: 'asking main' },
  ] as const)(
    'Settings from $kind (asks: $asks, focus: $focused) reaches the $destination window',
    async ({ kind, asks, focused, destination }) => {
      const r = installRig();
      const recent = r.openPage('main', null);
      const main = r.openPage('main', null);
      const asker = r.openPage(kind, null);
      r.report(recent.id, THIS_COMPUTER_HOME);
      r.setFocusedWindow(focused === 'main' ? main.id : asker.id);

      r.landing.openSettings(asks ? asker.window.webContents : undefined, 'background-process');
      const id = {
        'asking main': asker.window.id,
        'focused main': main.window.id,
        'most recent main': recent.window.id,
      }[destination];
      expect(await r.load(id)).toEqual({
        kind: 'take-target',
        result: { kind: 'settings', section: 'background-process' },
      });
    },
  );

  test.each(['plugins', 'spelling', 'about', 'agent-connections'] as const)(
    'the open-settings command delivers %s to a main window',
    async (section) => {
      const r = installRig();
      const main = r.openPage('main', null);
      const note = r.openPage('note', null);
      const sender = note.window.webContents;
      await r.load(main.window.id);

      const noRecentFiles = () => ({ localFs: true, recentFiles: [] });
      dispatchMenuCommand(
        { kind: 'command', command: 'open-settings' },
        sender,
        r.landing,
        vi.fn(),
        noRecentFiles,
      );
      dispatchMenuCommand(
        { kind: 'command', command: 'open-settings', section },
        sender,
        r.landing,
        vi.fn(),
        noRecentFiles,
      );
      expect(r.sentTo(main.window.id)).toEqual([
        { kind: 'settings' },
        { kind: 'settings', section },
      ]);
    },
  );

  test('Settings asked for at launch leaves a restored window still loading its brain, and opens in its own window', async () => {
    const r = installRig({
      initial: setSavedWindows(emptyState(), [
        { kind: 'main', target: { kind: 'brain', brain: cloudBrain(1) }, bounds: null },
      ]),
    });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.openSettings(),
    });
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: brainTarget(cloudBrain(1)) });
    expect(await r.load(2)).toEqual({ kind: 'take-target', result: { kind: 'settings' } });
  });

  test('Settings asked for while the focused window is still loading toward a brain leaves it that brain', async () => {
    const r = installRig();
    r.landing.land(brainTarget(localBrain(1)));
    r.setFocusedWindow(r.id(1));
    r.landing.openSettings();
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: brainTarget(localBrain(1)) });
    expect(r.opened()).toEqual([brainTarget(localBrain(1)), { kind: 'settings' }]);
  });

  test('Settings asked for after a loading window has taken its brain goes to that window', async () => {
    const r = installRig();
    r.landing.land(brainTarget(localBrain(1)));
    r.setFocusedWindow(r.id(1));
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: brainTarget(localBrain(1)) });
    r.landing.openSettings();
    r.landing.openSettings(undefined, 'about');
    expect(r.opened()).toEqual([brainTarget(localBrain(1))]);
    expect(r.sentTo(1)).toEqual([{ kind: 'settings' }, { kind: 'settings', section: 'about' }]);
  });

  test('a window opening with no target keeps the Settings it was handed when a brain lands', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    r.landing.openSettings();
    r.landing.land(brainTarget(localBrain(1)));
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: { kind: 'settings' } });
    expect(r.opened()).toEqual([null, brainTarget(localBrain(1))]);
  });

  test('Settings asked for again while its own window is still loading goes to that window', async () => {
    const r = installRig();
    r.landing.openSettings();
    r.landing.openSettings(undefined, 'about');
    expect(r.opened()).toEqual([{ kind: 'settings' }]);
    expect(await r.load(1)).toEqual({
      kind: 'take-target',
      result: { kind: 'settings', section: 'about' },
    });
  });

  test('Settings opens in a new window when the chosen window can no longer take it', async () => {
    const r = installRig();
    const main = r.openPage('main', null);
    await r.load(main.window.id);
    r.report(main.window.id, THIS_COMPUTER_HOME);
    main.window.url = 'https://example.com/';
    r.landing.openSettings();
    expect(r.opened()).toEqual([{ kind: 'settings' }]);
  });

  test('Settings opens in the window used last, or in a new window when there is none', async () => {
    const empty = installRig();
    empty.landing.openSettings();
    expect(await empty.load(1)).toEqual({ kind: 'take-target', result: { kind: 'settings' } });

    const r = installRig();
    r.landing.openNewWindow();
    r.landing.openNewWindow();
    r.report(1, THIS_COMPUTER_HOME);
    r.report(2, THIS_COMPUTER_HOME);
    r.focus(1);
    r.landing.openSettings();
    expect(await r.load(1)).toEqual({ kind: 'take-target', result: { kind: 'settings' } });
  });
});
