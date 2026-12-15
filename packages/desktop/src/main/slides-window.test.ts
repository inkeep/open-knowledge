import { describe, expect, test, vi } from 'vitest';
import {
  type ContainedDeckWindow,
  containToDeckOrigin,
  slidesWindowChrome,
  waitForSlidevRenderer,
} from './slides-window.ts';

describe('slidesWindowChrome', () => {
  test('gives the deck an ordinary native title bar to drag by', () => {
    const chrome = slidesWindowChrome();
    expect(chrome.titleBarStyle).toBe('default');
    expect(chrome.titleBarOverlay).toBe(false);
  });

  test('clears the macOS chrome the shared defaults set for OK-rendered windows', () => {
    const chrome = slidesWindowChrome();
    expect(chrome.transparent).toBe(false);
    expect(chrome.trafficLightPosition).toBeUndefined();
    expect(chrome.vibrancy).toBeUndefined();
    expect(chrome.visualEffectState).toBeUndefined();
    expect(Object.keys(chrome).sort()).toEqual([
      'titleBarOverlay',
      'titleBarStyle',
      'trafficLightPosition',
      'transparent',
      'vibrancy',
      'visualEffectState',
    ]);
  });
});

function containedWindow() {
  let windowOpenHandler: ((details: { url: string }) => { action: 'allow' | 'deny' }) | undefined;
  let willNavigateHandler:
    | ((event: { preventDefault: () => void }, url: string) => void)
    | undefined;
  let willRedirectHandler:
    | ((event: { preventDefault: () => void }, url: string) => void)
    | undefined;
  let permissionHandler:
    | ((contents: unknown, permission: string, callback: (granted: boolean) => void) => void)
    | undefined;
  let permissionCheckHandler: ((contents: unknown, permission: string) => boolean) | undefined;
  const window = {
    id: 80_001,
    on: () => {},
    webContents: {
      setWindowOpenHandler: (
        handler: (details: { url: string }) => { action: 'allow' | 'deny' },
      ) => {
        windowOpenHandler = handler;
      },
      on: (
        event: string,
        handler: (event: { preventDefault: () => void }, url: string) => void,
      ) => {
        if (event === 'will-navigate') willNavigateHandler = handler;
        if (event === 'will-redirect') willRedirectHandler = handler;
      },
      session: {
        setPermissionRequestHandler: (
          handler: (
            contents: unknown,
            permission: string,
            callback: (granted: boolean) => void,
          ) => void,
        ) => {
          permissionHandler = handler;
        },
        setPermissionCheckHandler: (
          handler: (contents: unknown, permission: string) => boolean,
        ) => {
          permissionCheckHandler = handler;
        },
      },
    },
  } as unknown as ContainedDeckWindow;
  containToDeckOrigin(window, () => 'http://localhost:4300');
  return {
    requestNewWindow: (url: string) => windowOpenHandler?.({ url }),
    navigateTo: (url: string) => {
      let prevented = false;
      willNavigateHandler?.({ preventDefault: () => (prevented = true) }, url);
      return prevented;
    },
    redirectTo: (url: string) => {
      let prevented = false;
      willRedirectHandler?.({ preventDefault: () => (prevented = true) }, url);
      return prevented;
    },
    decidePermission: (permission: string) => {
      const decisions: boolean[] = [];
      permissionHandler?.({}, permission, (granted) => decisions.push(granted));
      return decisions;
    },
    checkPermission: (permission: string) => permissionCheckHandler?.({}, permission),
  };
}

const ELECTRON_PERMISSION_REQUESTS = [
  'clipboard-read',
  'clipboard-sanitized-write',
  'display-capture',
  'fileSystem',
  'fullscreen',
  'geolocation',
  'idle-detection',
  'keyboardLock',
  'media',
  'mediaKeySystem',
  'midi',
  'midiSysex',
  'notifications',
  'openExternal',
  'pointerLock',
  'screen-wake-lock',
  'speaker-selection',
  'storage-access',
  'system-wake-lock',
  'top-level-storage-access',
  'unknown',
  'window-management',
] as const;

const ELECTRON_PERMISSION_CHECKS = [
  'automatic-fullscreen',
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'geolocation',
  'hid',
  'idle-detection',
  'media',
  'midi',
  'midiSysex',
  'notifications',
  'openExternal',
  'screen-wake-lock',
  'serial',
  'storage-access',
  'usb',
  'window-management',
] as const;

const SLIDEV_PRESENTATION_NEEDS: readonly string[] = ['fullscreen', 'clipboard-sanitized-write'];

describe('containToDeckOrigin', () => {
  test('denies every new-window request the deck makes — no window.open to any origin', () => {
    const contained = containedWindow();

    expect(contained.requestNewWindow('https://evil.example/phish')).toEqual({ action: 'deny' });
    expect(contained.requestNewWindow('http://localhost:4300/presenter')).toEqual({
      action: 'deny',
    });
  });

  test('blocks a top-level navigation off the deck origin but allows in-deck routing', () => {
    const contained = containedWindow();

    expect(contained.navigateTo('https://evil.example/phish')).toBe(true);
    expect(contained.navigateTo('http://localhost:4300/presenter')).toBe(false);
    expect(contained.navigateTo('not a url')).toBe(true);
  });

  test('refuses a cross-origin redirect that a same-origin navigation lands on', () => {
    const contained = containedWindow();

    expect(contained.redirectTo('https://evil.example/phish')).toBe(true);
    expect(contained.redirectTo('http://localhost:4300/1')).toBe(false);
  });

  test("grants a deck's permission requests only for fullscreen and sanitized clipboard writes", () => {
    const contained = containedWindow();

    const decided = Object.fromEntries(
      ELECTRON_PERMISSION_REQUESTS.map((permission) => [
        permission,
        contained.decidePermission(permission),
      ]),
    );

    expect(decided).toEqual(
      Object.fromEntries(
        ELECTRON_PERMISSION_REQUESTS.map((permission) => [
          permission,
          [SLIDEV_PRESENTATION_NEEDS.includes(permission)],
        ]),
      ),
    );
  });

  test("answers a deck's permission checks the way it answers its requests", () => {
    const contained = containedWindow();

    const checked = Object.fromEntries(
      ELECTRON_PERMISSION_CHECKS.map((permission) => [
        permission,
        contained.checkPermission(permission),
      ]),
    );

    expect(checked).toEqual(
      Object.fromEntries(
        ELECTRON_PERMISSION_CHECKS.map((permission) => [
          permission,
          SLIDEV_PRESENTATION_NEEDS.includes(permission),
        ]),
      ),
    );
  });
});

describe('waitForSlidevRenderer', () => {
  test('keeps polling until Slidev mounts a deck page', async () => {
    let now = 0;
    const probes = [false, false, true];
    const probe = vi.fn(async () => probes.shift());

    await expect(
      waitForSlidevRenderer({
        probe,
        isProcessAlive: () => true,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        timeoutMs: 1_000,
        pollIntervalMs: 100,
      }),
    ).resolves.toEqual({ kind: 'rendered' });
    expect(probe).toHaveBeenCalledTimes(3);
  });

  test('fails when the shell stays empty through the renderer deadline', async () => {
    let now = 0;
    const probe = vi.fn(async () => false);

    await expect(
      waitForSlidevRenderer({
        probe,
        isProcessAlive: () => true,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        timeoutMs: 200,
        pollIntervalMs: 100,
      }),
    ).resolves.toEqual({ kind: 'timed-out' });
    expect(probe).toHaveBeenCalledTimes(3);
  });

  test('fails immediately when Slidev exits before mounting', async () => {
    const probe = vi.fn(async () => true);

    await expect(
      waitForSlidevRenderer({
        probe,
        isProcessAlive: () => false,
        now: () => 0,
        sleep: async () => {},
      }),
    ).resolves.toEqual({ kind: 'process-exited' });
    expect(probe).not.toHaveBeenCalled();
  });

  test('a probe that never settles is bounded without starting overlapping probes', async () => {
    const probe = vi.fn(() => new Promise<unknown>(() => {}));

    await expect(
      waitForSlidevRenderer({
        probe,
        isProcessAlive: () => true,
        now: () => 0,
        sleep: async () => {},
        timeoutMs: 1,
      }),
    ).resolves.toEqual({ kind: 'timed-out' });
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
