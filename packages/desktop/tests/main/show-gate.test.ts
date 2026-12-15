import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type BrowserWindowLike,
  createShowGateRegistry,
  type ShowGateController,
  type ShowGateRegistry,
} from '../../src/main/show-gate.ts';

interface CapturedTimer {
  cb: () => void;
  ms: number;
  handle: unknown;
}

interface MockWindow extends BrowserWindowLike {
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  fireReadyToShow: () => void;
  markDestroyed: () => void;
  markVisible: () => void;
}

function makeWindow(): MockWindow {
  let readyToShowCb: (() => void) | null = null;
  let destroyed = false;
  let visible = false;
  const show = vi.fn(() => {
    visible = true;
  });
  const showInactive = vi.fn(() => {
    visible = true;
  });
  return {
    show,
    showInactive,
    isDestroyed: vi.fn(() => destroyed),
    isVisible: vi.fn(() => visible),
    on: vi.fn(() => {}) as BrowserWindowLike['on'],
    once: vi.fn((event: 'ready-to-show', cb: () => void) => {
      if (event === 'ready-to-show') readyToShowCb = cb;
    }) as BrowserWindowLike['once'],
    focus: vi.fn(() => {}),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(() => {}),
    webContents: {
      send: vi.fn(() => {}),
      once: vi.fn(() => {}),
      setWindowOpenHandler: vi.fn(() => {}),
      on: vi.fn(() => {}) as BrowserWindowLike['webContents']['on'],
    },
    loadURL: vi.fn(() => Promise.resolve()),
    fireReadyToShow: () => readyToShowCb?.(),
    markDestroyed: () => {
      destroyed = true;
    },
    markVisible: () => {
      visible = true;
    },
  };
}

interface TestEnv {
  timers: CapturedTimer[];
  cleared: unknown[];
  warns: Array<{ obj: object; msg: string }>;
  onShown: ReturnType<typeof vi.fn>;
  registry: ShowGateController;
}

function buildEnv(opts?: { timeoutMs?: number; shouldRevealInactive?: () => boolean }): TestEnv {
  const timers: CapturedTimer[] = [];
  const cleared: unknown[] = [];
  const warns: Array<{ obj: object; msg: string }> = [];
  const onShown = vi.fn();
  const registry = createShowGateRegistry({
    log: {
      warn: (obj, msg) => {
        warns.push({ obj, msg });
      },
    },
    setTimeout: (cb, ms) => {
      const handle = { id: timers.length };
      timers.push({ cb, ms, handle });
      return handle;
    },
    clearTimeout: (handle) => {
      cleared.push(handle);
    },
    timeoutMs: opts?.timeoutMs,
    onShown,
    shouldRevealInactive: opts?.shouldRevealInactive,
  });
  return { timers, cleared, warns, onShown, registry };
}

describe('createShowGateRegistry — dual-signal show contract', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = buildEnv();
  });

  test('both signals (ready-to-show first) → show called exactly once', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });

    win.fireReadyToShow();
    expect(win.show).not.toHaveBeenCalled();

    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  test('note window reveals on the same dual signal as every other kind', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'note' });

    win.fireReadyToShow();
    expect(win.show).not.toHaveBeenCalled();

    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  test('onShown fires once with the window kind after a successful show', () => {
    const onShown = vi.fn((_kind: string) => {});
    const registry = createShowGateRegistry({
      log: { warn: () => {} },
      setTimeout: (cb, ms) => ({ cb, ms }),
      clearTimeout: () => {},
      onShown,
    });
    const win = makeWindow();
    registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    expect(onShown).not.toHaveBeenCalled();
    registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(onShown).toHaveBeenCalledTimes(1);
    expect(onShown).toHaveBeenCalledWith('main');
  });

  test('a throwing onShown is isolated and does not break show', () => {
    const registry = createShowGateRegistry({
      log: { warn: () => {} },
      setTimeout: (cb, ms) => ({ cb, ms }),
      clearTimeout: () => {},
      onShown: () => {
        throw new Error('boom');
      },
    });
    const win = makeWindow();
    registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    expect(() => registry.fireThemeApplied(win)).not.toThrow();
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  test('both signals (theme-applied first) → show called exactly once', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });

    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();

    win.fireReadyToShow();
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  test('only ready-to-show → show NOT called (theme signal still pending)', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    expect(win.show).not.toHaveBeenCalled();
    expect(env.warns).toHaveLength(0);
  });

  test('only theme-applied → show NOT called (chrome signal still pending)', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
    expect(env.warns).toHaveLength(0);
  });

  test('show is idempotent — duplicate signal arrival does not double-fire', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  test('register schedules a 5_000ms safety timer by default', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    expect(env.timers).toHaveLength(1);
    expect(env.timers[0]?.ms).toBe(5_000);
  });

  test('register passes the configured timeoutMs through to setTimeout', () => {
    const customEnv = buildEnv({ timeoutMs: 50 });
    const win = makeWindow();
    customEnv.registry.register(win, { kind: 'main' });
    expect(customEnv.timers).toHaveLength(1);
    expect(customEnv.timers[0]?.ms).toBe(50);
  });
});

describe('createShowGateRegistry — timeout fallback', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = buildEnv();
  });

  test('neither signal + timeout fires → show called with structured warn missing=both', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    env.timers[0]?.cb();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(env.warns).toHaveLength(1);
    expect(env.warns[0]?.obj).toEqual({
      event: 'show-gate-timeout',
      missing: 'both',
      windowKind: 'main',
    });
  });

  test('only ready-to-show + timeout → show called with missing=theme-applied', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    expect(win.show).not.toHaveBeenCalled();
    env.timers[0]?.cb();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(env.warns[0]?.obj).toEqual({
      event: 'show-gate-timeout',
      missing: 'theme-applied',
      windowKind: 'main',
    });
  });

  test('note window + timeout → show called with the note kind in the warning', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'note' });
    win.fireReadyToShow();
    expect(win.show).not.toHaveBeenCalled();
    env.timers[0]?.cb();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(env.warns[0]?.obj).toEqual({
      event: 'show-gate-timeout',
      missing: 'theme-applied',
      windowKind: 'note',
    });
  });

  test('only theme-applied + timeout → show called with missing=ready-to-show', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'terminal' });
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
    env.timers[0]?.cb();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(env.warns[0]?.obj).toEqual({
      event: 'show-gate-timeout',
      missing: 'ready-to-show',
      windowKind: 'terminal',
    });
  });

  test('both signals before timeout → timeout no-ops (idempotent)', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
    env.timers[0]?.cb();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(env.warns).toHaveLength(0);
  });

  test('window destroyed before signals + timeout → no show, no warn, no onShown', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.markDestroyed();
    expect(env.timers).toHaveLength(1);
    env.timers[0]?.cb();
    expect(win.show).not.toHaveBeenCalled();
    expect(env.onShown).not.toHaveBeenCalled();
    expect(env.warns).toHaveLength(0);
  });

  test('window already visible before timeout → no show, no warn (race race-resolved)', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.markVisible();
    env.timers[0]?.cb();
    expect(win.show).not.toHaveBeenCalled();
    expect(env.warns).toHaveLength(0);
  });

  test('window already visible before timeout still fires onShown once', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.markVisible();
    env.timers[0]?.cb();
    expect(win.show).not.toHaveBeenCalled();
    expect(env.onShown).toHaveBeenCalledTimes(1);
    expect(env.onShown).toHaveBeenCalledWith('main');
  });
});

describe('createShowGateRegistry — dispose + cleanup', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = buildEnv();
  });

  test('dispose() before either signal → subsequent fireThemeApplied is no-op', () => {
    const win = makeWindow();
    const dispose = env.registry.register(win, { kind: 'main' });
    dispose();
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
  });

  test('dispose() before either signal → timeout is no-op (no warn, no show)', () => {
    const win = makeWindow();
    const dispose = env.registry.register(win, { kind: 'main' });
    dispose();
    env.timers[0]?.cb();
    expect(win.show).not.toHaveBeenCalled();
    expect(env.warns).toHaveLength(0);
  });

  test('fireThemeApplied for an unregistered window → no-op (no throw)', () => {
    const stranger = makeWindow();
    expect(() => env.registry.fireThemeApplied(stranger)).not.toThrow();
    expect(stranger.show).not.toHaveBeenCalled();
  });

  test('two windows are tracked independently — one signaling does not show the other', () => {
    const a = makeWindow();
    const b = makeWindow();
    env.registry.register(a, { kind: 'main' });
    env.registry.register(b, { kind: 'main' });

    a.fireReadyToShow();
    env.registry.fireThemeApplied(a);
    expect(a.show).toHaveBeenCalledTimes(1);
    expect(b.show).not.toHaveBeenCalled();

    b.fireReadyToShow();
    env.registry.fireThemeApplied(b);
    expect(b.show).toHaveBeenCalledTimes(1);
  });

  test('shown window is removed from registry — late fireThemeApplied is no-op', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  test('dispose() clears the safety timer so the closure is not pinned past dispose', () => {
    const win = makeWindow();
    const dispose = env.registry.register(win, { kind: 'main' });
    expect(env.timers).toHaveLength(1);
    expect(env.cleared).toHaveLength(0);
    dispose();
    expect(env.cleared).toHaveLength(1);
    expect(env.cleared[0]).toBe(env.timers[0]?.handle);
  });

  test('show after both signals also clears the safety timer', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(env.cleared).toHaveLength(1);
    expect(env.cleared[0]).toBe(env.timers[0]?.handle);
  });
});

describe('createShowGateRegistry — destroyed-window race on the happy path', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = buildEnv();
  });

  test('window destroyed between both signals and maybeShow → does not call show', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    win.markDestroyed();
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
    expect(env.onShown).not.toHaveBeenCalled();
  });

  test('window already-visible between both signals and maybeShow → does not double-show', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    win.markVisible();
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
  });

  test('window already visible before both signals still fires onShown once', () => {
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.markVisible();
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
    expect(env.onShown).toHaveBeenCalledTimes(1);
    expect(env.onShown).toHaveBeenCalledWith('main');
  });
});

describe('createShowGateRegistry — show() throws past the destroyed-window guard', () => {
  let env: TestEnv;

  beforeEach(() => {
    env = buildEnv();
  });

  function makeThrowingWindow(): MockWindow {
    const win = makeWindow();
    win.show = vi.fn(() => {
      throw new Error('Object has been destroyed');
    });
    return win;
  }

  test('happy-path show throws → catch logs structured warn + does not propagate', () => {
    const win = makeThrowingWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    expect(() => env.registry.fireThemeApplied(win)).not.toThrow();
    const failure = env.warns.find(
      (w) => (w.obj as { event?: unknown }).event === 'show-gate-show-failed',
    );
    expect(failure).toBeDefined();
    expect(failure?.obj).toMatchObject({
      event: 'show-gate-show-failed',
      windowKind: 'main',
    });
    expect((failure?.obj as { err?: Error } | undefined)?.err?.message).toBe(
      'Object has been destroyed',
    );
  });

  test('happy-path show throws → states Map entry is released (no leak)', () => {
    const win = makeThrowingWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    win.show = vi.fn(() => {});
    env.registry.fireThemeApplied(win);
    expect(win.show).not.toHaveBeenCalled();
  });

  test('timeout-path show throws → catch logs warn + does not escape setTimeout', () => {
    const win = makeThrowingWindow();
    env.registry.register(win, { kind: 'terminal' });
    expect(() => env.timers[0]?.cb()).not.toThrow();
    const failure = env.warns.find(
      (w) => (w.obj as { event?: unknown }).event === 'show-gate-show-failed',
    );
    expect(failure).toBeDefined();
    expect(failure?.obj).toMatchObject({
      event: 'show-gate-show-failed',
      windowKind: 'terminal',
    });
    expect((failure?.obj as { err?: Error } | undefined)?.err?.message).toBe(
      'Object has been destroyed',
    );
    const timeout = env.warns.find(
      (w) => (w.obj as { event?: unknown }).event === 'show-gate-timeout',
    );
    expect(timeout).toBeDefined();
  });
});

describe('createShowGateRegistry — inactive reveal', () => {
  function reveal(registry: ShowGateRegistry, win: MockWindow): void {
    registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    registry.fireThemeApplied(win);
  }

  test('predicate false → reveals with a focusing show()', () => {
    const env = buildEnv({ shouldRevealInactive: () => false });
    const win = makeWindow();
    reveal(env.registry, win);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.showInactive).not.toHaveBeenCalled();
  });

  test('predicate omitted → reveals with a focusing show()', () => {
    const env = buildEnv();
    const win = makeWindow();
    reveal(env.registry, win);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.showInactive).not.toHaveBeenCalled();
  });

  test.each(['readiness', 'timeout'])(
    'a foreground claim keeps a pending %s reveal inactive and later opens focusing',
    (completion) => {
      const env = buildEnv({ shouldRevealInactive: () => false });
      const pending = makeWindow();
      const foreground = makeWindow();
      foreground.markVisible();
      env.registry.register(pending, { kind: 'main' });
      pending.fireReadyToShow();
      expect(pending.show).not.toHaveBeenCalled();
      expect(pending.showInactive).not.toHaveBeenCalled();

      env.registry.claimForeground(foreground);
      if (completion === 'readiness') {
        env.registry.fireThemeApplied(pending);
      } else {
        expect(env.timers).toHaveLength(1);
        env.timers.forEach(({ cb }) => {
          cb();
        });
      }
      expect(pending.showInactive).toHaveBeenCalledTimes(1);
      expect(pending.show).not.toHaveBeenCalled();

      const later = makeWindow();
      reveal(env.registry, later);
      expect(later.show).toHaveBeenCalledTimes(1);
      expect(later.showInactive).not.toHaveBeenCalled();
    },
  );

  test('predicate true → reveals via showInactive(), never show()', () => {
    const env = buildEnv({ shouldRevealInactive: () => true });
    const win = makeWindow();
    reveal(env.registry, win);
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.isVisible?.()).toBe(true);
  });

  test('predicate is read at reveal time, not at registration time', () => {
    let inactive = true;
    const env = buildEnv({ shouldRevealInactive: () => inactive });
    const early = makeWindow();
    const late = makeWindow();
    env.registry.register(early, { kind: 'main' });
    env.registry.register(late, { kind: 'main' });

    early.fireReadyToShow();
    env.registry.fireThemeApplied(early);
    expect(early.showInactive).toHaveBeenCalledTimes(1);

    inactive = false;
    late.fireReadyToShow();
    env.registry.fireThemeApplied(late);
    expect(late.show).toHaveBeenCalledTimes(1);
    expect(late.showInactive).not.toHaveBeenCalled();
  });

  test('the timeout fallback honors the predicate too', () => {
    const env = buildEnv({ shouldRevealInactive: () => true });
    const win = makeWindow();
    env.registry.register(win, { kind: 'main' });
    win.fireReadyToShow();
    env.timers[0]?.cb();
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
  });

  test('a throwing predicate degrades to show() and warns rather than stranding the window', () => {
    const env = buildEnv({
      shouldRevealInactive: () => {
        throw new Error('predicate exploded');
      },
    });
    const win = makeWindow();
    env.registry.register(win, { kind: 'terminal' });
    win.fireReadyToShow();
    env.registry.fireThemeApplied(win);
    expect(win.show).toHaveBeenCalledTimes(1);
    const warn = env.warns.find(
      (w) => (w.obj as { event?: unknown }).event === 'show-gate-reveal-predicate-failed',
    );
    expect(warn?.obj).toMatchObject({ windowKind: 'terminal' });
  });

  test('a window without showInactive still reveals when the predicate is true', () => {
    const env = buildEnv({ shouldRevealInactive: () => true });
    const win = makeWindow();
    (win as { showInactive?: unknown }).showInactive = undefined;
    reveal(env.registry, win);
    expect(win.show).toHaveBeenCalledTimes(1);
  });
});
