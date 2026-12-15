import type {
  CloudCloseBlocked,
  CloudCloseTrigger,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import { createUpdatePreparation } from '../update-preparation.ts';
import { type CloseGuardWindow, installCloudCloseGuard } from './close-guard.ts';

type Listener = () => void;
type QuitEvent = { defaultPrevented: boolean; preventDefault(): void };
type QuitListener = (event: QuitEvent) => void;
type FakeEvent = {
  preventDefault(): void;
  readonly isMainFrame?: boolean;
  readonly isSameDocument?: boolean;
};
type UnloadListener = (event: FakeEvent, ...details: unknown[]) => void;
type WebContentsEvent =
  | 'will-prevent-unload'
  | 'did-start-navigation'
  | 'did-navigate'
  | 'did-frame-navigate'
  | 'did-navigate-in-page'
  | 'did-fail-provisional-load'
  | 'render-process-gone';

class FakeWindow implements CloseGuardWindow {
  destroyed = false;
  reloaded = false;
  readonly navigations: string[] = [];
  entries = 1;
  committed = 0;
  private pending: number | null = null;
  private readonly closeListeners: Listener[] = [];
  private readonly closedListeners: Listener[] = [];
  private readonly webContentsListeners = new Map<WebContentsEvent, UnloadListener[]>();
  readonly webContents: CloseGuardWindow['webContents'];

  constructor(
    private readonly electron: FakeElectron,
    readonly id: number,
    public guarded: boolean,
  ) {
    this.webContents = {
      id,
      on: (event: WebContentsEvent, listener: UnloadListener) => {
        this.webContentsListeners.set(event, [...this.listenersFor(event), listener]);
      },
      reload: () => this.reload(),
      reloadIgnoringCache: () =>
        this.navigate('reload-ignoring-cache', this.committed, this.committed),
      navigationHistory: {
        getActiveIndex: () => this.pending ?? this.committed,
        goToIndex: (index: number) => this.traverseTo(index),
      },
    };
  }

  on(event: 'close' | 'closed', listener: Listener): void {
    (event === 'close' ? this.closeListeners : this.closedListeners).push(listener);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  close(): void {
    if (this.destroyed) return;
    for (const listener of this.closeListeners) listener();
    this.electron.later(() => {
      if (this.destroyed) return;
      if (this.unloadProceeds()) this.finish();
      else this.electron.closeCancelled();
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.finish();
  }

  reload(): void {
    this.navigate('reload', this.committed, this.committed);
  }

  followLink(): void {
    this.navigate('push', this.committed, this.committed + 1);
  }

  back(): void {
    this.traverseTo(this.committed - 1);
  }

  forward(): void {
    this.traverseTo(this.committed + 1);
  }

  subframeNavigationStarts(): void {
    this.startNavigation({ isMainFrame: false, isSameDocument: false });
  }

  subframeNavigatesAway(): void {
    this.electron.later(() => {
      this.startNavigation({ isMainFrame: false, isSameDocument: false });
      this.committed += 1;
      this.entries = this.committed + 1;
      for (const listener of this.listenersFor('did-frame-navigate')) listener(noEvent);
    });
  }

  sameDocumentNavigationStarts(): void {
    this.startNavigation({ isMainFrame: true, isSameDocument: true });
  }

  sameDocumentNavigates(): void {
    this.electron.later(() => {
      this.startNavigation({ isMainFrame: true, isSameDocument: true });
      this.committed += 1;
      this.entries = this.committed + 1;
      for (const listener of this.listenersFor('did-navigate-in-page')) listener(noEvent);
    });
  }

  crash(): void {
    for (const listener of this.listenersFor('render-process-gone')) listener(noEvent);
  }

  reloadFails(): void {
    this.electron.later(() => {
      if (!this.unloadProceeds()) return;
      this.startNavigation({ isMainFrame: true, isSameDocument: false });
      this.failLoad(true, -105, 'ERR_NAME_NOT_RESOLVED');
    });
  }

  subframeFailsToLoad(): void {
    this.electron.later(() => {
      this.startNavigation({ isMainFrame: false, isSameDocument: false });
      this.failLoad(false, -105, 'ERR_NAME_NOT_RESOLVED');
    });
  }

  loadIsAborted(): void {
    this.electron.later(() => {
      if (!this.unloadProceeds()) return;
      this.startNavigation({ isMainFrame: true, isSameDocument: false });
      this.failLoad(true, -3, 'ERR_ABORTED');
    });
  }

  private failLoad(isMainFrame: boolean, errorCode: number, errorDescription: string): void {
    for (const listener of this.listenersFor('did-fail-provisional-load'))
      listener(noEvent, errorCode, errorDescription, 'https://brain.example/page', isMainFrame);
  }

  private startNavigation(details: { isMainFrame: boolean; isSameDocument: boolean }): void {
    for (const listener of this.listenersFor('did-start-navigation'))
      listener({ ...noEvent, ...details });
  }

  private traverseTo(index: number): void {
    this.navigate(`traverse to ${index}`, index, index);
  }

  private navigate(kind: string, pending: number, target: number): void {
    this.reloaded = false;
    this.electron.later(() => {
      this.pending = pending;
      const proceeds = this.unloadProceeds();
      this.pending = null;
      if (!proceeds) return;
      this.startNavigation({ isMainFrame: true, isSameDocument: false });
      if (kind === 'push') this.entries = target + 1;
      this.committed = target;
      this.navigations.push(kind);
      this.reloaded = kind === 'reload';
      for (const listener of this.listenersFor('did-navigate')) listener(noEvent);
      for (const listener of this.listenersFor('did-frame-navigate')) listener(noEvent);
    });
  }

  private listenersFor(event: WebContentsEvent): UnloadListener[] {
    return this.webContentsListeners.get(event) ?? [];
  }

  private unloadProceeds(): boolean {
    if (!this.guarded) return true;
    let proceed = false;
    for (const listener of this.listenersFor('will-prevent-unload'))
      listener({
        preventDefault: () => {
          proceed = true;
        },
      });
    return proceed;
  }

  private finish(): void {
    this.destroyed = true;
    for (const listener of this.closedListeners) listener();
    this.electron.windowClosed();
  }
}

const noEvent = { preventDefault: () => {} };

class FakeElectron {
  readonly windows: FakeWindow[] = [];
  exited = false;
  quitRequests = 0;
  private quitting = false;
  private readonly tasks: Array<() => void> = [];
  private readonly beforeQuit: QuitListener[] = [];
  private readonly created: Array<(window: FakeWindow) => void> = [];

  later(task: () => void): void {
    this.tasks.push(task);
  }

  run(): void {
    for (let task = this.tasks.shift(); task !== undefined; task = this.tasks.shift()) task();
  }

  onWindowCreated(listener: (window: FakeWindow) => void): void {
    this.created.push(listener);
  }

  onBeforeQuit(listener: QuitListener): void {
    this.beforeQuit.push(listener);
  }

  prependBeforeQuit(listener: QuitListener): void {
    this.beforeQuit.unshift(listener);
  }

  open(guarded: boolean): FakeWindow {
    const window = new FakeWindow(this, 100 + this.windows.length, guarded);
    this.windows.push(window);
    for (const listener of this.created) listener(window);
    return window;
  }

  quit(): void {
    this.quitRequests += 1;
    if (this.quitting) return;
    const event: QuitEvent = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const listener of this.beforeQuit) listener(event);
    if (event.defaultPrevented) return;
    this.quitting = true;
    for (const window of this.windows) window.close();
    this.windowClosed();
  }

  closeCancelled(): void {
    this.quitting = false;
  }

  windowClosed(): void {
    if (this.quitting && this.windows.every((window) => window.destroyed)) this.exited = true;
  }
}

function rig(
  opts: {
    readonly unasked?: readonly number[];
    readonly holdsUnload?: (window: FakeWindow) => Promise<boolean>;
  } = {},
) {
  const electron = new FakeElectron();
  const onQuitCancelled = vi.fn();
  const signals: Array<{ readonly window: number; readonly trigger: CloudCloseTrigger }> = [];
  const questions: CloudCloseBlocked[] = [];
  const broughtForward: number[] = [];
  const unasked = new Set(opts.unasked ?? []);
  const guard = installCloudCloseGuard<FakeWindow>({
    onWindowCreated: (listener) => electron.onWindowCreated(listener),
    onBeforeQuit: (listener) =>
      electron.onBeforeQuit((event) => {
        if (!event.defaultPrevented) listener();
      }),
    canAsk: (webContentsId) => !unasked.has(webContentsId),
    holdsUnload: opts.holdsUnload ?? (async (window) => !window.destroyed && window.guarded),
    signal: (window, blocked) => {
      signals.push({ window: window.id, trigger: blocked.trigger });
      questions.push(blocked);
    },
    bringForward: (window) => {
      broughtForward.push(window.id);
    },
    quit: () => electron.quit(),
    onQuitCancelled,
    defer: (fn) => electron.later(fn),
  });
  return { electron, guard, signals, questions, broughtForward, onQuitCancelled };
}

describe('a window whose page refuses to unload', () => {
  test('a blocked close keeps the window open and asks that window only', () => {
    const { electron, signals } = rig();
    const blocked = electron.open(true);
    const other = electron.open(true);

    blocked.close();
    electron.run();

    expect(blocked.destroyed).toBe(false);
    expect(other.destroyed).toBe(false);
    expect(signals).toEqual([{ window: blocked.id, trigger: 'close' }]);
  });

  test('leaving anyway closes the window without asking again', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();

    expect(window.destroyed).toBe(true);
    expect(signals).toHaveLength(1);
  });

  test('staying keeps the window, and closing it later asks again', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    expect(guard.decide(window.id, 'stay')).toEqual({ ok: true });
    electron.run();
    expect(window.destroyed).toBe(false);

    window.close();
    electron.run();
    expect(window.destroyed).toBe(false);
    expect(signals).toEqual([
      { window: window.id, trigger: 'close' },
      { window: window.id, trigger: 'close' },
    ]);
  });

  test('a decision from a window other than the blocked one is ignored', () => {
    const { electron, guard } = rig();
    const blocked = electron.open(true);
    const bystander = electron.open(true);
    blocked.close();
    electron.run();

    expect(guard.decide(bystander.id, 'leave')).toEqual({ ok: false, reason: 'not-blocked' });
    expect(guard.decide(999, 'leave')).toEqual({ ok: false, reason: 'not-blocked' });
    electron.run();
    expect(blocked.destroyed).toBe(false);
    expect(bystander.destroyed).toBe(false);

    expect(guard.decide(blocked.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(blocked.destroyed).toBe(true);
  });

  test('a decision is answered once', () => {
    const { electron, guard } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    expect(guard.decide(window.id, 'stay')).toEqual({ ok: true });
    expect(guard.decide(window.id, 'leave')).toEqual({ ok: false, reason: 'not-blocked' });
    electron.run();
    expect(window.destroyed).toBe(false);
  });

  test('a decision that is neither leave nor stay is refused and changes nothing', () => {
    const { electron, guard } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    expect(guard.decide(window.id, 'close')).toEqual({ ok: false, reason: 'invalid-request' });
    expect(guard.decide(window.id, { decision: 'leave' })).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(window.destroyed).toBe(true);
  });

  test('a window whose page has nothing unfinished closes as before', () => {
    const { electron, signals } = rig();
    const window = electron.open(false);

    window.close();
    electron.run();

    expect(window.destroyed).toBe(true);
    expect(signals).toEqual([]);
  });
});

describe('a page that refuses to unload for a navigation', () => {
  test('a held reload keeps the page and asks that window, without closing it', () => {
    const { electron, signals } = rig();
    const held = electron.open(true);
    const other = electron.open(true);

    held.reload();
    electron.run();

    expect(held.reloaded).toBe(false);
    expect(held.destroyed).toBe(false);
    expect(other.reloaded).toBe(false);
    expect(signals).toEqual([{ window: held.id, trigger: 'navigate' }]);
  });

  test('leaving anyway lets the retried navigation through once, and keeps the window open', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.reload();
    electron.run();

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(window.destroyed).toBe(false);
    expect(window.reloaded).toBe(false);

    window.reload();
    electron.run();
    expect(window.reloaded).toBe(true);
    expect(signals).toHaveLength(1);

    window.reload();
    electron.run();
    expect(window.reloaded).toBe(false);
    expect(signals).toEqual([
      { window: window.id, trigger: 'navigate' },
      { window: window.id, trigger: 'navigate' },
    ]);
  });

  test('staying keeps the page, and the next held navigation asks again', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.reload();
    electron.run();

    expect(guard.decide(window.id, 'stay')).toEqual({ ok: true });
    window.reload();
    electron.run();

    expect(window.reloaded).toBe(false);
    expect(signals).toEqual([
      { window: window.id, trigger: 'navigate' },
      { window: window.id, trigger: 'navigate' },
    ]);
  });

  test('a leave the retry no longer needed does not let a later held navigation through', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.reload();
    electron.run();
    guard.decide(window.id, 'leave');

    window.guarded = false;
    window.reload();
    electron.run();
    expect(window.reloaded).toBe(true);

    window.guarded = true;
    window.reload();
    electron.run();
    expect(window.reloaded).toBe(false);
    expect(signals).toHaveLength(2);
  });

  test('closing after a held navigation asks about the close', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.reload();
    electron.run();

    window.close();
    electron.run();
    expect(signals.at(-1)).toEqual({ window: window.id, trigger: 'close' });

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(window.destroyed).toBe(true);
  });
});

describe('a held navigation main can name is replayed exactly on leave', () => {
  function atSecondDocument(electron: FakeElectron) {
    const window = electron.open(false);
    window.followLink();
    electron.run();
    window.guarded = true;
    return window;
  }

  test('leaving anyway after a held Back goes back, not a reload', () => {
    const { electron, guard, signals } = rig();
    const window = atSecondDocument(electron);

    window.back();
    electron.run();
    expect(window.committed).toBe(1);
    expect(signals).toEqual([{ window: window.id, trigger: 'navigate' }]);

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();

    expect(window.committed).toBe(0);
    expect(window.navigations).toEqual(['push', 'traverse to 0']);
  });

  test('leaving anyway after a held Forward goes forward, not a reload', () => {
    const { electron, guard } = rig();
    const window = atSecondDocument(electron);
    window.guarded = false;
    window.back();
    electron.run();
    window.guarded = true;

    window.forward();
    electron.run();
    expect(window.committed).toBe(0);

    guard.decide(window.id, 'leave');
    electron.run();

    expect(window.committed).toBe(1);
    expect(window.navigations).toEqual(['push', 'traverse to 0', 'traverse to 1']);
  });

  test.each(['reload', 'reload-ignoring-cache'] as const)(
    'a %s main starts through the guard is asked about, and leaving anyway repeats it',
    (kind) => {
      const { electron, guard, signals } = rig();
      const window = atSecondDocument(electron);

      guard.reload(window, kind);
      electron.run();
      expect(window.navigations).toEqual(['push']);
      expect(signals).toEqual([{ window: window.id, trigger: 'navigate' }]);

      guard.decide(window.id, 'leave');
      electron.run();

      expect(window.navigations).toEqual(['push', kind]);
      expect(window.committed).toBe(1);
    },
  );

  test('a held navigation main cannot name is not replayed, and only the next attempt goes through', () => {
    const { electron, guard, signals } = rig();
    const window = atSecondDocument(electron);

    window.followLink();
    electron.run();
    guard.decide(window.id, 'leave');
    electron.run();
    expect(window.navigations).toEqual(['push']);

    window.followLink();
    electron.run();
    expect(window.navigations).toEqual(['push', 'push']);

    window.followLink();
    electron.run();
    expect(window.navigations).toEqual(['push', 'push']);
    expect(signals).toHaveLength(2);
  });

  test('a reload main started that the page let through is not replayed for a later held navigation', () => {
    const { electron, guard } = rig();
    const window = atSecondDocument(electron);
    window.guarded = false;
    guard.reload(window, 'reload');
    electron.run();
    window.guarded = true;

    window.followLink();
    electron.run();
    guard.decide(window.id, 'leave');
    electron.run();

    expect(window.navigations).toEqual(['push', 'reload']);
  });

  test('a Back after the person stayed is replayed when they later leave', () => {
    const { electron, guard } = rig();
    const window = atSecondDocument(electron);
    window.reload();
    electron.run();
    guard.decide(window.id, 'stay');

    window.back();
    electron.run();
    guard.decide(window.id, 'leave');
    electron.run();

    expect(window.navigations).toEqual(['push', 'traverse to 0']);
  });
});

describe('exactly one side owns the replay of a held navigation', () => {
  test('main tells the page whether main or the page replays the held navigation', () => {
    const { electron, guard, questions } = rig();
    const window = electron.open(false);
    window.followLink();
    electron.run();
    window.guarded = true;

    window.back();
    electron.run();
    guard.decide(window.id, 'stay');
    guard.reload(window, 'reload');
    electron.run();
    guard.decide(window.id, 'stay');
    window.reload();
    electron.run();

    expect(questions).toEqual([
      { trigger: 'navigate', replayedBy: 'main' },
      { trigger: 'navigate', replayedBy: 'main' },
      { trigger: 'navigate', replayedBy: 'page' },
    ]);
  });

  test("a held link after a subframe added a history entry is the page's to replay, not a traversal", () => {
    const { electron, guard, questions } = rig();
    const window = electron.open(true);
    window.subframeNavigatesAway();
    electron.run();

    window.followLink();
    electron.run();
    expect(questions).toEqual([{ trigger: 'navigate', replayedBy: 'page' }]);

    guard.decide(window.id, 'leave');
    electron.run();
    expect(window.navigations).toEqual([]);
    expect(window.committed).toBe(1);
  });

  test("a held link after an in-app route change is the page's to replay, not a traversal", () => {
    const { electron, guard, questions } = rig();
    const window = electron.open(true);
    window.sameDocumentNavigates();
    electron.run();

    window.followLink();
    electron.run();
    expect(questions).toEqual([{ trigger: 'navigate', replayedBy: 'page' }]);

    guard.decide(window.id, 'leave');
    electron.run();
    expect(window.navigations).toEqual([]);
    expect(window.committed).toBe(1);
  });

  test('the pass for a hold neither side can name ends at the next main frame navigation start', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.followLink();
    electron.run();
    guard.decide(window.id, 'leave');
    electron.run();

    window.guarded = false;
    window.reload();
    electron.run();
    window.guarded = true;
    window.followLink();
    electron.run();

    expect(window.navigations).toEqual(['reload']);
    expect(signals).toHaveLength(2);
  });
});

describe('a navigation pass stays scoped to the navigation it was granted for', () => {
  function withArmedPass() {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.followLink();
    electron.run();
    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    return { electron, guard, signals, window };
  }

  test('a subframe or same-document navigation start does not spend the pass before the retry', () => {
    const { electron, signals, window } = withArmedPass();

    window.subframeNavigationStarts();
    window.sameDocumentNavigationStarts();
    window.followLink();
    electron.run();

    expect(window.navigations).toEqual(['push']);
    expect(signals).toHaveLength(1);
  });

  test('a window close while a navigation pass is armed still asks about the close', () => {
    const { electron, guard, signals, window } = withArmedPass();

    window.close();
    electron.run();

    expect(window.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: window.id, trigger: 'close' });
    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(window.destroyed).toBe(true);
  });

  test('a quit while a navigation pass is armed still asks about the quit', () => {
    const { electron, signals, window } = withArmedPass();

    electron.quit();
    electron.run();

    expect(electron.exited).toBe(false);
    expect(window.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: window.id, trigger: 'quit' });
  });
});

describe('a held navigation while a close or quit question is open', () => {
  test('leaves the quit question in place, and leaving then quits without replaying the navigation', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    electron.quit();
    electron.run();

    window.reload();
    electron.run();

    expect(signals).toEqual([{ window: window.id, trigger: 'quit' }]);
    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(electron.exited).toBe(true);
    expect(window.navigations).toEqual([]);
  });

  test('leaves the close question in place, and leaving then closes the window', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    window.reload();
    electron.run();

    expect(signals).toEqual([{ window: window.id, trigger: 'close' }]);
    guard.decide(window.id, 'leave');
    electron.run();
    expect(window.destroyed).toBe(true);
  });
});

describe('a close or quit question ends with the page that showed it', () => {
  test('a close question whose page was reloaded away does not refuse a later held navigation', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    window.guarded = false;
    guard.reload(window, 'reload');
    electron.run();
    window.guarded = true;
    window.followLink();
    electron.run();

    expect(signals).toEqual([
      { window: window.id, trigger: 'close' },
      { window: window.id, trigger: 'navigate' },
    ]);
  });

  const pageGoesAway = {
    'reloaded away': (window: FakeWindow) => {
      window.guarded = false;
      window.reload();
    },
    crashed: (window: FakeWindow) => window.crash(),
    'was replaced by an error page': (window: FakeWindow) => {
      window.guarded = false;
      window.reloadFails();
    },
  };

  test.each(Object.keys(pageGoesAway) as Array<keyof typeof pageGoesAway>)(
    'a quit question whose page %s cancels the quit, so a window that agreed is asked again',
    (gone) => {
      const { electron, guard, signals, onQuitCancelled } = rig();
      const agreed = electron.open(true);
      const asking = electron.open(true);
      electron.quit();
      electron.run();
      expect(guard.decide(agreed.id, 'leave')).toEqual({ ok: true });

      pageGoesAway[gone](asking);
      electron.run();
      expect(onQuitCancelled).toHaveBeenCalledOnce();

      agreed.close();
      electron.run();
      expect(agreed.destroyed).toBe(false);
      expect(signals.at(-1)).toEqual({ window: agreed.id, trigger: 'close' });
    },
  );

  test('a quit question stays open when a main frame load is aborted, because the page stays', () => {
    const { electron, guard, onQuitCancelled } = rig();
    const window = electron.open(true);
    electron.quit();
    electron.run();

    window.guarded = false;
    window.loadIsAborted();
    electron.run();
    expect(onQuitCancelled).not.toHaveBeenCalled();

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(electron.exited).toBe(true);
  });

  test('a quit question stays open when only a subframe fails to load', () => {
    const { electron, guard, onQuitCancelled } = rig();
    const window = electron.open(true);
    electron.quit();
    electron.run();

    window.subframeFailsToLoad();
    electron.run();
    expect(onQuitCancelled).not.toHaveBeenCalled();

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(electron.exited).toBe(true);
  });
});

describe('a window that closes while its quit question is open', () => {
  test('closing it outside a quit cancels the quit, so a window that agreed is asked again', () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const asking = electron.open(true);
    const agreed = electron.open(true);
    electron.quit();
    electron.run();
    guard.decide(agreed.id, 'leave');
    electron.run();

    asking.guarded = false;
    asking.close();
    electron.run();
    expect(asking.destroyed).toBe(true);
    expect(onQuitCancelled).toHaveBeenCalledExactlyOnceWith('question-withdrawn');
    expect(electron.exited).toBe(false);

    agreed.close();
    electron.run();
    expect(agreed.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: agreed.id, trigger: 'close' });
  });

  test('destroying it outside a quit, after a close it held, cancels the quit, so a window that agreed is asked again', () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const asking = electron.open(true);
    const agreed = electron.open(true);
    electron.quit();
    electron.run();
    guard.decide(agreed.id, 'leave');
    electron.run();

    asking.close();
    electron.run();
    expect(asking.destroyed).toBe(false);
    expect(onQuitCancelled).not.toHaveBeenCalled();

    asking.destroy();
    electron.run();
    expect(onQuitCancelled).toHaveBeenCalledOnce();
    expect(electron.exited).toBe(false);

    agreed.close();
    electron.run();
    expect(agreed.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: agreed.id, trigger: 'close' });
  });

  test('a second quit after its upload finished closes it and exits without cancelling anything', () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const asking = electron.open(true);
    const agreed = electron.open(true);
    electron.quit();
    electron.run();
    guard.decide(agreed.id, 'leave');
    electron.run();

    asking.guarded = false;
    electron.quit();
    electron.run();

    expect(electron.exited).toBe(true);
    expect([asking.destroyed, agreed.destroyed]).toEqual([true, true]);
    expect(onQuitCancelled).not.toHaveBeenCalled();
    expect(signals).toEqual([
      { window: asking.id, trigger: 'quit' },
      { window: agreed.id, trigger: 'quit' },
    ]);
  });

  test('an install-on-quit whose preparation released its upload is not cancelled when that quit closes it', async () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const asking = electron.open(true);
    const agreed = electron.open(true);
    electron.quit();
    electron.run();
    guard.decide(agreed.id, 'leave');
    electron.run();

    let updateDownloaded = false;
    const resumeCloudSync = vi.fn();
    const preparation = createUpdatePreparation({
      selected: () => updateDownloaded,
      postponeQuit: () => false,
      unexpectedFailure: () => {},
      prepare: async () => {
        asking.guarded = false;
        return undefined;
      },
      restore: resumeCloudSync,
      blocked: () => {},
      defer: (fn) => electron.later(fn),
      quit: () => electron.quit(),
    });
    electron.prependBeforeQuit((event) => preparation.beforeQuit(event));
    onQuitCancelled.mockImplementation(() => preparation.cancel());
    updateDownloaded = true;

    electron.quit();
    expect(electron.exited).toBe(false);
    await preparation.prepare();
    electron.run();

    expect(electron.exited).toBe(true);
    expect([asking.destroyed, agreed.destroyed]).toEqual([true, true]);
    expect(onQuitCancelled).not.toHaveBeenCalled();
    expect(resumeCloudSync).not.toHaveBeenCalled();
    expect(signals).toEqual([
      { window: asking.id, trigger: 'quit' },
      { window: agreed.id, trigger: 'quit' },
    ]);
  });
});

describe('quitting with uploads only the sync daemon still holds', () => {
  test('the quit asks no window and exits, because daemon uploads never make a page refuse to unload', () => {
    const { electron, signals } = rig();
    const editing = electron.open(false);
    const other = electron.open(false);

    electron.quit();
    electron.run();

    expect(signals).toEqual([]);
    expect([editing.destroyed, other.destroyed]).toEqual([true, true]);
    expect(electron.exited).toBe(true);
    expect(electron.quitRequests).toBe(1);
  });
});

describe('quitting with windows whose pages refuse to unload', () => {
  test('the quit waits for every blocked window, reports nothing cancelled while it asks, and resumes once all leave', () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const first = electron.open(true);
    const second = electron.open(true);
    const idle = electron.open(false);

    electron.quit();
    electron.run();

    expect(idle.destroyed).toBe(true);
    expect(first.destroyed).toBe(false);
    expect(second.destroyed).toBe(false);
    expect(electron.exited).toBe(false);
    expect(signals).toEqual([
      { window: first.id, trigger: 'quit' },
      { window: second.id, trigger: 'quit' },
    ]);
    expect(onQuitCancelled).not.toHaveBeenCalled();

    expect(guard.decide(first.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(electron.quitRequests).toBe(1);
    expect(first.destroyed).toBe(false);

    expect(guard.decide(second.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(electron.quitRequests).toBe(2);
    expect(first.destroyed).toBe(true);
    expect(second.destroyed).toBe(true);
    expect(electron.exited).toBe(true);
    expect(signals).toHaveLength(2);
  });

  test('a window that stays cancels the quit, and a window that had agreed is asked again later', () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const agreed = electron.open(true);
    const declined = electron.open(true);
    electron.quit();
    electron.run();

    expect(guard.decide(agreed.id, 'leave')).toEqual({ ok: true });
    expect(guard.decide(declined.id, 'stay')).toEqual({ ok: true });
    expect(onQuitCancelled).toHaveBeenCalledOnce();
    electron.run();

    expect(electron.quitRequests).toBe(1);
    expect(electron.exited).toBe(false);
    expect(agreed.destroyed).toBe(false);
    expect(declined.destroyed).toBe(false);

    agreed.close();
    electron.run();
    expect(agreed.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: agreed.id, trigger: 'close' });
  });

  test('after a cancelled quit, leaving a window still asking closes only that window', () => {
    const { electron, guard } = rig();
    const declined = electron.open(true);
    const undecided = electron.open(true);
    electron.quit();
    electron.run();

    guard.decide(declined.id, 'stay');
    expect(guard.decide(undecided.id, 'leave')).toEqual({ ok: true });
    electron.run();

    expect(undecided.destroyed).toBe(true);
    expect(declined.destroyed).toBe(false);
    expect(electron.quitRequests).toBe(1);
    expect(electron.exited).toBe(false);
  });

  test('a close after the quit was cancelled is asked as a window close', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    electron.quit();
    electron.run();
    guard.decide(window.id, 'stay');

    window.close();
    electron.run();

    expect(signals).toEqual([
      { window: window.id, trigger: 'quit' },
      { window: window.id, trigger: 'close' },
    ]);
  });

  test('quitting while a window is already asking about its close turns the question into a quit', () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);
    window.close();
    electron.run();

    electron.quit();
    electron.run();
    expect(signals.at(-1)).toEqual({ window: window.id, trigger: 'quit' });

    expect(guard.decide(window.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(electron.exited).toBe(true);
  });
});

describe('a window that cannot show the question, such as a slides window, whose page refuses to unload', () => {
  test('a quit it cancels is reported as cancelled once, and the window is not asked', () => {
    const { electron, signals, onQuitCancelled } = rig({ unasked: [100] });
    const refusing = electron.open(true);
    const idle = electron.open(false);

    electron.quit();
    electron.run();

    expect(idle.destroyed).toBe(true);
    expect(refusing.destroyed).toBe(false);
    expect(electron.exited).toBe(false);
    expect(signals).toEqual([]);
    expect(onQuitCancelled).toHaveBeenCalledExactlyOnceWith('page-refused-unload');
  });

  test('every quit it cancels is reported, not only the first', () => {
    const { electron, onQuitCancelled } = rig({ unasked: [100] });
    const refusing = electron.open(true);

    electron.quit();
    electron.run();
    const openedBetweenQuits = electron.open(false);
    electron.quit();
    electron.run();

    expect(openedBetweenQuits.destroyed).toBe(true);
    expect(refusing.destroyed).toBe(false);
    expect(electron.exited).toBe(false);
    expect(onQuitCancelled).toHaveBeenCalledTimes(2);
  });

  test('beside an app window that asks, the quit is reported cancelled once and the app window is still asked', () => {
    const { electron, signals, onQuitCancelled } = rig({ unasked: [100] });
    const slides = electron.open(true);
    const app = electron.open(true);

    electron.quit();
    electron.run();

    expect([slides.destroyed, app.destroyed]).toEqual([false, false]);
    expect(electron.exited).toBe(false);
    expect(signals).toEqual([{ window: app.id, trigger: 'quit' }]);
    expect(onQuitCancelled).toHaveBeenCalledOnce();
  });

  test('a close or a held navigation is refused without asking it', () => {
    const { electron, guard, signals, onQuitCancelled } = rig({ unasked: [100] });
    const refusing = electron.open(true);

    refusing.close();
    electron.run();
    refusing.reload();
    electron.run();

    expect(refusing.destroyed).toBe(false);
    expect(refusing.reloaded).toBe(false);
    expect(signals).toEqual([]);
    expect(guard.decide(refusing.id, 'leave')).toEqual({ ok: false, reason: 'not-blocked' });
    expect(onQuitCancelled).not.toHaveBeenCalled();
  });
});

describe('a refused ordinary close', () => {
  test('with no quit under way, reports no cancelled quit', () => {
    const { electron, onQuitCancelled } = rig();
    const refusing = electron.open(true);

    refusing.close();
    electron.run();

    expect(refusing.destroyed).toBe(false);
    expect(onQuitCancelled).not.toHaveBeenCalled();
  });
});

describe('quitting with windows whose pages unload', () => {
  test('the quit exits and is not reported as cancelled', () => {
    const { electron, onQuitCancelled } = rig();
    const first = electron.open(false);
    const second = electron.open(false);

    electron.quit();
    electron.run();

    expect([first.destroyed, second.destroyed]).toEqual([true, true]);
    expect(electron.exited).toBe(true);
    expect(onQuitCancelled).not.toHaveBeenCalled();
  });
});

describe('a Quit chosen in the menu bar or tray, which asks the windows before anything quits', () => {
  test('with no window holding unfinished work it agrees at once, asking nothing and closing nothing', async () => {
    const { electron, guard, signals } = rig();
    const windows = [electron.open(false), electron.open(false)];

    await expect(guard.askForQuit()).resolves.toBe('agreed');

    expect(signals).toEqual([]);
    expect(windows.map((window) => window.destroyed)).toEqual([false, false]);
    expect(electron.quitRequests).toBe(0);
  });

  test('each window holding work is asked the quit question while every window stays open, and once all leave anyway the quit that follows asks nothing again', async () => {
    const { electron, guard, signals, onQuitCancelled } = rig();
    const first = electron.open(true);
    const free = electron.open(false);
    const second = electron.open(true);

    const answer = guard.askForQuit();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals).toEqual([
      { window: first.id, trigger: 'quit' },
      { window: second.id, trigger: 'quit' },
    ]);
    expect(guard.decide(first.id, 'leave')).toEqual({ ok: true });
    electron.run();
    expect(first.destroyed).toBe(false);
    expect(guard.decide(second.id, 'leave')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('agreed');
    electron.run();
    expect([first, free, second].map((window) => window.destroyed)).toEqual([false, false, false]);
    expect(electron.quitRequests).toBe(0);

    guard.quitAsAgreed();
    electron.run();

    expect(electron.exited).toBe(true);
    expect(signals).toHaveLength(2);
    expect(onQuitCancelled).not.toHaveBeenCalled();
  });

  test('each window asked the quit question is brought forward so the person can answer it, and a window with nothing to ask stays where it is', async () => {
    const { electron, guard, signals, broughtForward } = rig();
    const first = electron.open(true);
    electron.open(false);
    const second = electron.open(true);

    void guard.askForQuit();
    await vi.waitFor(() => expect(signals).toHaveLength(2));

    expect(broughtForward).toEqual([first.id, second.id]);
  });

  test('a question asked by a window close or by the app quitting does not bring any window forward', () => {
    const closed = rig();
    closed.electron.open(true).close();
    closed.electron.run();
    const quit = rig();
    quit.electron.open(true);
    quit.electron.quit();
    quit.electron.run();

    expect(closed.signals.map((signal) => signal.trigger)).toEqual(['close']);
    expect(quit.signals.map((signal) => signal.trigger)).toEqual(['quit']);
    expect([...closed.broughtForward, ...quit.broughtForward]).toEqual([]);
  });

  test('a window that leaves anyway while another window is still being checked does not answer for that window', async () => {
    const slowProbe = Promise.withResolvers<boolean>();
    let slow: FakeWindow | undefined;
    const { electron, guard, signals } = rig({
      holdsUnload: (window) =>
        window === slow ? slowProbe.promise : Promise.resolve(window.guarded),
    });
    const quick = electron.open(true);
    slow = electron.open(true);
    let settled: string | null = null;

    const answer = guard.askForQuit();
    void answer.then((value) => {
      settled = value;
    });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(guard.decide(quick.id, 'leave')).toEqual({ ok: true });
    slowProbe.resolve(true);
    await slowProbe.promise;

    expect(signals).toEqual([
      { window: quick.id, trigger: 'quit' },
      { window: slow.id, trigger: 'quit' },
    ]);
    expect(settled).toBeNull();
    expect(guard.decide(slow.id, 'stay')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('stayed');
    expect(electron.quitRequests).toBe(0);
  });

  test('a window that answers Stay ends the Quit with every window open, and its next close asks again', async () => {
    const { electron, guard, signals } = rig();
    const staying = electron.open(true);
    const leaving = electron.open(true);

    const answer = guard.askForQuit();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(guard.decide(leaving.id, 'leave')).toEqual({ ok: true });
    expect(guard.decide(staying.id, 'stay')).toEqual({ ok: true });
    await expect(answer).resolves.toBe('stayed');
    electron.run();

    expect([staying, leaving].map((window) => window.destroyed)).toEqual([false, false]);
    expect(electron.quitRequests).toBe(0);
    staying.close();
    electron.run();
    expect(staying.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: staying.id, trigger: 'close' });
  });

  test('windows that agreed to a Quit that then did not happen ask again when they close or the app quits', async () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);

    const answer = guard.askForQuit();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    guard.decide(window.id, 'leave');
    await expect(answer).resolves.toBe('agreed');

    window.close();
    electron.run();
    expect(window.destroyed).toBe(false);
    expect(signals.at(-1)).toEqual({ window: window.id, trigger: 'close' });
    guard.decide(window.id, 'stay');

    electron.quit();
    electron.run();
    expect(electron.exited).toBe(false);
    expect(signals.at(-1)).toEqual({ window: window.id, trigger: 'quit' });
  });

  test('a window holding work that cannot show the question, such as a slides window, ends the Quit at once', async () => {
    const { electron, guard, signals } = rig({ unasked: [100] });
    const slides = electron.open(true);

    await expect(guard.askForQuit()).resolves.toBe('stayed');

    expect(signals).toEqual([]);
    expect(slides.destroyed).toBe(false);
  });

  test('a window whose page goes away while it asks ends the Quit', async () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);

    const answer = guard.askForQuit();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    window.crash();

    await expect(answer).resolves.toBe('stayed');
    expect(electron.quitRequests).toBe(0);
  });

  test('a second Quit chosen while the windows are asked waits for the same answer and asks no window twice', async () => {
    const { electron, guard, signals } = rig();
    const window = electron.open(true);

    const first = guard.askForQuit();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const second = guard.askForQuit();
    guard.decide(window.id, 'leave');

    await expect(Promise.all([first, second])).resolves.toEqual(['agreed', 'agreed']);
    expect(signals).toHaveLength(1);
  });
});
