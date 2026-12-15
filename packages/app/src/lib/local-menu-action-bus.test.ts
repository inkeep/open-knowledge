import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { switchBrainScope } from './brain-scope';
import type { OkMenuAction, OkMenuActionOrigin } from './desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
  subscribeLocalMenuAction,
} from './local-menu-action-bus';
import { MENU_SCAN_ROOT } from './local-menu-action-bus.reads';

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('local menu-action bus', () => {
  afterEach(() => {
    __resetLocalMenuActionBusForTests();
  });

  test('emit reaches every subscriber exactly once (no double-fire)', () => {
    const a = vi.fn(() => {});
    const b = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-sidebar'], a);
    subscribeLocalMenuAction(['toggle-sidebar'], b);

    emitLocalMenuAction('toggle-sidebar');

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenLastCalledWith('toggle-sidebar', { launcherBorne: false });
    expect(b).toHaveBeenLastCalledWith('toggle-sidebar', { launcherBorne: false });
  });

  test('the same handler subscribed once fires once per emit', () => {
    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(['new-terminal'], handler);

    emitLocalMenuAction('new-terminal');
    emitLocalMenuAction('new-terminal');

    expect(handler).toHaveBeenCalledTimes(2);
  });

  test('only the subscribers that declare an action receive it', () => {
    const terminal = vi.fn(() => {});
    const brain = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-terminal'], terminal);
    subscribeLocalMenuAction(['new-project'], brain);

    emitLocalMenuAction('toggle-terminal');

    expect(terminal).toHaveBeenCalledTimes(1);
    expect(brain).toHaveBeenCalledTimes(0);
  });

  test('unsubscribe stops delivery to that handler only', () => {
    const kept = vi.fn(() => {});
    const dropped = vi.fn(() => {});
    subscribeLocalMenuAction(['duplicate'], kept);
    const unsubscribe = subscribeLocalMenuAction(['duplicate'], dropped);

    unsubscribe();
    emitLocalMenuAction('duplicate');

    expect(kept).toHaveBeenCalledTimes(1);
    expect(dropped).toHaveBeenCalledTimes(0);
  });

  test('a handler that unsubscribes itself mid-dispatch still lets siblings run', () => {
    const order: string[] = [];
    let unsub: (() => void) | null = null;
    const first = vi.fn(() => {
      order.push('first');
      unsub?.();
    });
    const second = vi.fn(() => {
      order.push('second');
    });
    unsub = subscribeLocalMenuAction(['rename'], first);
    subscribeLocalMenuAction(['rename'], second);

    emitLocalMenuAction('rename');

    expect(order).toEqual(['first', 'second']);
    expect(second).toHaveBeenCalledTimes(1);
  });

  test('a throwing subscriber does not block delivery to later subscribers', () => {
    const originalConsoleError = console.error;
    const errorSpy = vi.fn(() => {});
    console.error = errorSpy;
    try {
      const order: string[] = [];
      subscribeLocalMenuAction(['rename'], () => {
        order.push('thrower');
        throw new Error('subscriber bug');
      });
      subscribeLocalMenuAction(['rename'], () => {
        order.push('sibling');
      });

      expect(() => emitLocalMenuAction('rename')).not.toThrow();
      expect(order).toEqual(['thrower', 'sibling']);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test('an emitter that declares itself launcher-borne delivers that origin', () => {
    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(['report-bug'], handler);

    emitLocalMenuAction('report-bug', { launcherBorne: true });

    expect(handler).toHaveBeenLastCalledWith('report-bug', { launcherBorne: true });
  });

  test('an emitter that declares nothing is launcher-free, not unclassified', () => {
    let seen: OkMenuActionOrigin | undefined;
    subscribeLocalMenuAction(['report-bug'], (_action, origin) => {
      seen = origin;
    });

    emitLocalMenuAction('report-bug');

    expect(seen).toEqual({ launcherBorne: false });
  });
});

describe('local menu-action bus — an action that arrives before its handler subscribes', () => {
  afterEach(() => {
    __resetLocalMenuActionBusForTests();
  });

  test('is held, in order and with its origin, and reaches its handler once that subscribes', async () => {
    expect(() => emitLocalMenuAction('new-doc')).not.toThrow();
    emitLocalMenuAction('rename', { launcherBorne: true });

    const seen: [OkMenuAction, OkMenuActionOrigin][] = [];
    subscribeLocalMenuAction(['new-doc', 'rename'], (action, origin) => {
      seen.push([action, origin]);
    });
    expect(seen).toEqual([]);
    await settle();

    expect(seen).toEqual([
      ['new-doc', { launcherBorne: false }],
      ['rename', { launcherBorne: true }],
    ]);
  });

  test('is delivered exactly once, so a handler that subscribes later never sees it', async () => {
    emitLocalMenuAction('toggle-terminal');
    const first = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-terminal'], first);
    await settle();

    const later = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-terminal'], later);
    await settle();

    expect(first).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledTimes(0);
  });

  test('reaches every handler of it that subscribes in the same task', async () => {
    emitLocalMenuAction('new-terminal');
    const pane = vi.fn(() => {});
    const sessions = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-terminal', 'new-terminal'], pane);
    subscribeLocalMenuAction(['new-terminal', 'kill-terminal'], sessions);
    await settle();

    expect(pane).toHaveBeenCalledTimes(1);
    expect(sessions).toHaveBeenCalledTimes(1);
  });

  test('is not handed to subscribers that do not declare it, and stays held for one that does', async () => {
    emitLocalMenuAction('toggle-terminal');
    const dialogs = vi.fn(() => {});
    subscribeLocalMenuAction(['new-project', 'report-bug', 'send-feedback'], dialogs);
    await settle();
    expect(dialogs).toHaveBeenCalledTimes(0);

    const pane = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-terminal'], pane);
    await settle();

    expect(pane).toHaveBeenCalledTimes(1);
  });

  test('survives an unsubscribe and resubscribe in the same task, reaching the live handler once', async () => {
    emitLocalMenuAction('toggle-agent-panel');
    const firstMount = vi.fn(() => {});
    const remount = vi.fn(() => {});
    const unsubscribe = subscribeLocalMenuAction(['toggle-agent-panel'], firstMount);
    unsubscribe();
    subscribeLocalMenuAction(['toggle-agent-panel'], remount);
    await settle();

    expect(firstMount).toHaveBeenCalledTimes(0);
    expect(remount).toHaveBeenCalledTimes(1);
  });

  test('is dropped when its handler unmounts before taking it, not kept for a later mount', async () => {
    emitLocalMenuAction('toggle-doc-panel');
    const unmounted = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-doc-panel'], unmounted)();
    await settle();

    const laterMount = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-doc-panel'], laterMount);
    await settle();

    expect(unmounted).toHaveBeenCalledTimes(0);
    expect(laterMount).toHaveBeenCalledTimes(0);
  });

  test('is not held once its handler has subscribed in this window, even after that handler unmounts', async () => {
    const unsubscribe = subscribeLocalMenuAction(['new-doc'], () => {});
    unsubscribe();
    emitLocalMenuAction('new-doc');

    const laterMount = vi.fn(() => {});
    subscribeLocalMenuAction(['new-doc'], laterMount);
    await settle();

    expect(laterMount).toHaveBeenCalledTimes(0);
  });

  test('is never held when it is destructive', async () => {
    emitLocalMenuAction('move-to-trash');
    emitLocalMenuAction('kill-terminal');
    emitLocalMenuAction('close-active-tab-or-window');
    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(
      ['move-to-trash', 'kill-terminal', 'close-active-tab-or-window'],
      handler,
    );
    await settle();

    expect(handler).toHaveBeenCalledTimes(0);
  });

  test('applies a toggle pressed twice in a row once', async () => {
    emitLocalMenuAction('toggle-terminal');
    emitLocalMenuAction('toggle-terminal');
    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-terminal'], handler);
    await settle();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('is discarded when the web shell switches brain before its handler mounts', async () => {
    emitLocalMenuAction('new-doc');
    switchBrainScope({ brainPath: '/ws/b' });
    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(['new-doc'], handler);
    await settle();
    switchBrainScope({ brainPath: null });

    expect(handler).toHaveBeenCalledTimes(0);
  });
});

type InboundMenuAction = (action: OkMenuAction, origin: OkMenuActionOrigin) => void;

describe('local menu-action bus — bridge forwarder', () => {
  const originalWindow = globalThis.window;

  function setDesktop(okDesktop: unknown): void {
    globalThis.window = { okDesktop } as unknown as Window & typeof globalThis;
  }

  afterEach(() => {
    __resetLocalMenuActionBusForTests();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  test('a single inbound native menu action fires each handler exactly once', () => {
    let inbound: InboundMenuAction | null = null;
    setDesktop({
      onMenuAction: (cb: InboundMenuAction) => {
        inbound = cb;
        return () => {};
      },
    });

    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(['toggle-sidebar'], handler);
    expect(inbound).not.toBeNull();
    inbound?.('toggle-sidebar', { launcherBorne: false });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenLastCalledWith('toggle-sidebar', { launcherBorne: false });
  });

  test('the forwarder hands subscribers the origin main stamped, not a default', () => {
    let inbound: InboundMenuAction | null = null;
    setDesktop({
      onMenuAction: (cb: InboundMenuAction) => {
        inbound = cb;
        return () => {};
      },
    });

    const handler = vi.fn(() => {});
    subscribeLocalMenuAction(['report-bug'], handler);
    inbound?.('report-bug', { launcherBorne: true });

    expect(handler).toHaveBeenLastCalledWith('report-bug', { launcherBorne: true });
  });

  test('a native menu action that reaches the window before its handler mounts is held for it', async () => {
    let inbound: InboundMenuAction | null = null;
    setDesktop({
      onMenuAction: (cb: InboundMenuAction) => {
        inbound = cb;
        return () => {};
      },
    });
    subscribeLocalMenuAction(['send-feedback'], () => {});

    inbound?.('report-bug', { launcherBorne: true });
    const reportBug = vi.fn(() => {});
    subscribeLocalMenuAction(['report-bug'], reportBug);
    await settle();

    expect(reportBug).toHaveBeenCalledTimes(1);
    expect(reportBug).toHaveBeenLastCalledWith('report-bug', { launcherBorne: true });
  });

  test('the forwarder installs once (ref-counted) and tears down when the last subscriber leaves', () => {
    let installs = 0;
    const unsubscribe = vi.fn(() => {});
    setDesktop({
      onMenuAction: () => {
        installs += 1;
        return unsubscribe;
      },
    });

    const off1 = subscribeLocalMenuAction(['rename'], () => {});
    const off2 = subscribeLocalMenuAction(['rename'], () => {});
    expect(installs).toBe(1);
    off1();
    expect(unsubscribe).toHaveBeenCalledTimes(0);
    off2();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('a partial bridge without onMenuAction never throws; direct emits still deliver', () => {
    setDesktop({});
    const handler = vi.fn(() => {});
    expect(() => subscribeLocalMenuAction(['rename'], handler)).not.toThrow();
    emitLocalMenuAction('rename');
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

const EXPECTED_EMITTERS = [
  {
    file: 'cloud-web/desktop-window/background-process-message.tsx',
    origins: ['<default: launcher-free>'],
  },
  {
    file: 'cloud-web/ReportBugSidebarItem.tsx',
    origins: ['{ launcherBorne: false }'],
  },
  { file: 'components/AppConnecting.tsx', origins: ['{ launcherBorne: false }'] },
  { file: 'components/CommandPalette.tsx', origins: ['{ launcherBorne: true }'] },
  {
    file: 'components/NavigationHistoryControls.tsx',
    origins: ['<default: launcher-free>', '<default: launcher-free>'],
  },
  { file: 'lib/menu-action-shortcuts.ts', origins: ['<default: launcher-free>'] },
  { file: 'settings/sections/FolderSyncIssues.tsx', origins: ['{ launcherBorne: true }'] },
];

function emitCallArguments(source: string): string[] {
  const calls: string[] = [];
  const needle = 'emitLocalMenuAction(';
  let from = 0;
  for (;;) {
    const at = source.indexOf(needle, from);
    if (at === -1) return calls;
    let depth = 0;
    let end = at + needle.length - 1;
    for (let i = end; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    calls.push(source.slice(at + needle.length, end));
    from = end + 1;
  }
}

function declaredOrigin(args: string): string {
  let depth = 0;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i];
    if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      const rest = args.slice(i + 1).trim();
      return rest.length > 0 ? rest : '<default: launcher-free>';
    }
  }
  return '<default: launcher-free>';
}

describe('local menu-action bus — production emitters declare their provenance', () => {
  test('the set of emitters and their declared origins is exactly the reviewed one', () => {
    const appSrc = join(import.meta.dir, '..', '..', '..', '..', MENU_SCAN_ROOT);
    const isTestLike = (name: string) => /\.(test|dom\.test|test-helper)\.[cm]?tsx?$/.test(name);
    const found: { file: string; origins: string[] }[] = [];
    const importsButUnparsed: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.[cm]?tsx?$/.test(entry.name) || isTestLike(entry.name)) continue;
        const source = readFileSync(full, 'utf8');
        if (full.endsWith('local-menu-action-bus.ts')) continue;
        const calls = emitCallArguments(source);
        if (calls.length === 0) {
          if (source.includes('emitLocalMenuAction'))
            importsButUnparsed.push(relative(appSrc, full));
          continue;
        }
        found.push({
          file: relative(appSrc, full),
          origins: calls.map(declaredOrigin),
        });
      }
    };
    walk(appSrc);

    expect(importsButUnparsed).toEqual([]);
    expect(found.sort((a, b) => a.file.localeCompare(b.file))).toEqual(EXPECTED_EMITTERS);
  });
});
