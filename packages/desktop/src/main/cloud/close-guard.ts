import {
  CLOUD_CLOSE_DECISIONS,
  type CloudCloseBlocked,
  type CloudCloseDecision,
  type CloudCloseDecisionResult,
  type CloudCloseTrigger,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { QuitWindowsAnswer } from '@inkeep/openknowledge-core/server';
import type { QuitCancelSource } from '../shutdown-latches.ts';
import type { WindowReload } from '../window-reload.ts';

export interface CloseGuardWindow {
  readonly webContents: {
    readonly id: number;
    readonly navigationHistory: {
      getActiveIndex(): number;
      goToIndex(index: number): void;
    };
    reload(): void;
    reloadIgnoringCache(): void;
    on(
      event: 'will-prevent-unload',
      listener: (event: { preventDefault(): void }) => void,
    ): unknown;
    on(
      event: 'did-start-navigation',
      listener: (details: {
        readonly isMainFrame: boolean;
        readonly isSameDocument: boolean;
      }) => void,
    ): unknown;
    on(event: 'did-frame-navigate', listener: () => void): unknown;
    on(event: 'did-navigate-in-page', listener: () => void): unknown;
    on(event: 'did-navigate', listener: () => void): unknown;
    on(
      event: 'did-fail-provisional-load',
      listener: (
        event: unknown,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => void,
    ): unknown;
    on(event: 'render-process-gone', listener: () => void): unknown;
  };
  on(event: 'close', listener: () => void): unknown;
  on(event: 'closed', listener: () => void): unknown;
  close(): void;
}

export interface CloudCloseGuardDeps<W extends CloseGuardWindow> {
  readonly onWindowCreated: (listener: (window: W) => void) => void;
  readonly onBeforeQuit: (listener: () => void) => void;
  readonly canAsk: (webContentsId: number) => boolean;
  readonly holdsUnload: (window: W) => Promise<boolean>;
  readonly signal: (window: W, blocked: CloudCloseBlocked) => void;
  readonly bringForward: (window: W) => void;
  readonly quit: () => void;
  readonly onQuitCancelled?: (source: QuitCancelSource) => void;
  readonly defer?: (fn: () => void) => void;
}

export interface CloudCloseGuard {
  decide(webContentsId: number, decision: unknown): CloudCloseDecisionResult;
  reload(window: CloseGuardWindow, reload: WindowReload): void;
  askForQuit(): Promise<QuitWindowsAnswer>;
  quitAsAgreed(): void;
}

interface QuitAsk {
  readonly waiting: Set<number>;
  readonly agreed: Set<number>;
  probed: boolean;
  readonly answer: Promise<QuitWindowsAnswer>;
  readonly settle: (answer: QuitWindowsAnswer) => void;
}

interface GuardedWindow<W> {
  readonly window: W;
  closingFor: Exclude<CloudCloseTrigger, 'navigate'> | null;
  blockedFor: CloudCloseTrigger | null;
  leaving: boolean;
  navigationAllowed: boolean;
  reloadRequested: WindowReload | null;
  committedIndex: number;
  replay: (() => void) | null;
}

const ERR_ABORTED = -3;

const UNLOAD_HELD_PROBE = "!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))";

export async function pageHoldsUnload(contents: {
  isDestroyed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
}): Promise<boolean> {
  if (contents.isDestroyed()) return false;
  try {
    return (await contents.executeJavaScript(UNLOAD_HELD_PROBE)) === true;
  } catch {
    return false;
  }
}

function isDecision(value: unknown): value is CloudCloseDecision {
  return CLOUD_CLOSE_DECISIONS.some((decision) => decision === value);
}

function reloadWindow(window: CloseGuardWindow, reload: WindowReload): void {
  if (reload === 'reload') window.webContents.reload();
  else window.webContents.reloadIgnoringCache();
}

function replayOfHeldNavigation(
  window: CloseGuardWindow,
  reloadRequested: WindowReload | null,
  committedIndex: number,
): (() => void) | null {
  if (reloadRequested !== null) return () => reloadWindow(window, reloadRequested);
  const history = window.webContents.navigationHistory;
  const target = history.getActiveIndex();
  if (target === committedIndex) return null;
  return () => history.goToIndex(target);
}

export function installCloudCloseGuard<W extends CloseGuardWindow>(
  deps: CloudCloseGuardDeps<W>,
): CloudCloseGuard {
  const defer = deps.defer ?? ((fn: () => void) => setImmediate(fn));
  const windows = new Map<number, GuardedWindow<W>>();
  const quit = { waiting: new Set<number>(), leaving: new Set<number>() };
  let quitTurn = false;
  let quitCancelReported = false;
  let quitAsk: QuitAsk | null = null;
  let agreedForQuit = new Set<number>();

  const reportQuitCancelled = (source: QuitCancelSource) => {
    if (quitCancelReported) return;
    quitCancelReported = true;
    deps.onQuitCancelled?.(source);
  };

  const cancelQuit = () => {
    for (const id of quit.leaving) {
      const guarded = windows.get(id);
      if (guarded !== undefined) guarded.leaving = false;
    }
    quit.leaving.clear();
    quit.waiting.clear();
  };

  const withdrawQuestion = (id: number, guarded: GuardedWindow<W>, source: QuitCancelSource) => {
    guarded.blockedFor = null;
    if (quitAsk?.waiting.delete(id)) quitAsk.settle('stayed');
    if (!quit.waiting.delete(id)) return;
    cancelQuit();
    reportQuitCancelled(source);
  };

  const askWindow = async (ask: QuitAsk, id: number, guarded: GuardedWindow<W>) => {
    if (!(await deps.holdsUnload(guarded.window)) || quitAsk !== ask) return;
    if (!deps.canAsk(id)) return ask.settle('stayed');
    guarded.blockedFor = 'quit';
    guarded.replay = null;
    ask.waiting.add(id);
    deps.bringForward(guarded.window);
    deps.signal(guarded.window, { trigger: 'quit' });
  };

  deps.onBeforeQuit(() => {
    if (quitTurn) return;
    quitTurn = true;
    quitCancelReported = false;
    defer(() => {
      quitTurn = false;
    });
  });

  deps.onWindowCreated((window) => {
    const id = window.webContents.id;
    const guarded: GuardedWindow<W> = {
      window,
      closingFor: null,
      blockedFor: null,
      leaving: false,
      navigationAllowed: false,
      reloadRequested: null,
      committedIndex: window.webContents.navigationHistory.getActiveIndex(),
      replay: null,
    };
    windows.set(id, guarded);
    window.on('close', () => {
      guarded.closingFor = quitTurn ? 'quit' : 'close';
    });
    window.webContents.on('will-prevent-unload', (event) => {
      const reloadRequested = guarded.reloadRequested;
      guarded.reloadRequested = null;
      const closing = guarded.closingFor;
      guarded.closingFor = null;
      if (guarded.leaving) {
        event.preventDefault();
        return;
      }
      if (closing === null && guarded.navigationAllowed) {
        guarded.navigationAllowed = false;
        event.preventDefault();
        return;
      }
      if (!deps.canAsk(id)) {
        if (closing === 'quit') reportQuitCancelled('page-refused-unload');
        return;
      }
      if (closing !== null) {
        guarded.blockedFor = closing;
        guarded.replay = null;
        if (closing === 'quit') quit.waiting.add(id);
        deps.signal(window, { trigger: closing });
        return;
      }
      if (guarded.blockedFor === 'close' || guarded.blockedFor === 'quit') return;
      const replay = replayOfHeldNavigation(window, reloadRequested, guarded.committedIndex);
      guarded.blockedFor = 'navigate';
      guarded.replay = replay;
      deps.signal(window, { trigger: 'navigate', replayedBy: replay === null ? 'page' : 'main' });
    });
    window.webContents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      guarded.navigationAllowed = false;
      guarded.reloadRequested = null;
    });
    const commit = () => {
      guarded.committedIndex = window.webContents.navigationHistory.getActiveIndex();
    };
    window.webContents.on('did-frame-navigate', commit);
    window.webContents.on('did-navigate-in-page', commit);
    const pageGone = () => withdrawQuestion(id, guarded, 'question-withdrawn');
    window.webContents.on('did-navigate', pageGone);
    window.webContents.on(
      'did-fail-provisional-load',
      (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
        if (isMainFrame && errorCode !== ERR_ABORTED) pageGone();
      },
    );
    window.webContents.on('render-process-gone', pageGone);
    window.on('closed', () => {
      windows.delete(id);
      quit.leaving.delete(id);
      if (guarded.closingFor === 'quit') quit.waiting.delete(id);
      else pageGone();
    });
  });

  return {
    decide(webContentsId, decision) {
      if (!isDecision(decision)) return { ok: false, reason: 'invalid-request' };
      const guarded = windows.get(webContentsId);
      if (guarded === undefined || guarded.blockedFor === null) {
        return { ok: false, reason: 'not-blocked' };
      }
      if (decision === 'stay') {
        withdrawQuestion(webContentsId, guarded, 'person-stayed');
        return { ok: true };
      }
      const trigger = guarded.blockedFor;
      guarded.blockedFor = null;
      if (quitAsk?.waiting.delete(webContentsId)) {
        quitAsk.agreed.add(webContentsId);
        if (quitAsk.probed && quitAsk.waiting.size === 0) quitAsk.settle('agreed');
        if (!quit.waiting.has(webContentsId)) return { ok: true };
      }
      const partOfQuit = quit.waiting.delete(webContentsId);
      if (trigger === 'navigate') {
        guarded.navigationAllowed = true;
        guarded.replay?.();
        return { ok: true };
      }
      guarded.leaving = true;
      if (!partOfQuit) {
        guarded.window.close();
        return { ok: true };
      }
      quit.leaving.add(webContentsId);
      if (quit.waiting.size === 0) {
        quit.leaving.clear();
        deps.quit();
      }
      return { ok: true };
    },
    reload(window, reload) {
      const guarded = windows.get(window.webContents.id);
      if (guarded !== undefined) guarded.reloadRequested = reload;
      reloadWindow(window, reload);
    },
    askForQuit() {
      if (quitAsk !== null) return quitAsk.answer;
      const { promise, resolve } = Promise.withResolvers<QuitWindowsAnswer>();
      const ask: QuitAsk = {
        waiting: new Set(),
        agreed: new Set(),
        probed: false,
        answer: promise,
        settle: (answer) => {
          if (quitAsk !== ask) return;
          quitAsk = null;
          agreedForQuit = answer === 'agreed' ? ask.agreed : new Set();
          resolve(answer);
        },
      };
      quitAsk = ask;
      agreedForQuit = new Set();
      void Promise.all([...windows].map(([id, guarded]) => askWindow(ask, id, guarded))).then(
        () => {
          ask.probed = true;
          if (ask.waiting.size === 0) ask.settle('agreed');
        },
      );
      return promise;
    },
    quitAsAgreed() {
      for (const id of agreedForQuit) {
        const guarded = windows.get(id);
        if (guarded === undefined) continue;
        guarded.leaving = true;
        quit.leaving.add(id);
      }
      agreedForQuit = new Set();
      deps.quit();
    },
  };
}
