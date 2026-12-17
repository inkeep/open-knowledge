import { describe, expect, test } from 'vitest';
import {
  decideLastWindowClosed,
  decideRelaunch,
  followWindowlessApp,
  type RelaunchWindowCandidate,
} from './last-window-policy.ts';

describe('when the last window closes', () => {
  test.each([
    { sessionEnding: false, showIcon: true },
    { sessionEnding: false, showIcon: false },
    { sessionEnding: true, showIcon: true },
  ])(
    'macOS keeps the app running (session ending: $sessionEnding, icon on: $showIcon)',
    (flags) => {
      expect(decideLastWindowClosed({ platform: 'darwin', ...flags })).toBe('stay');
    },
  );

  describe.each<NodeJS.Platform>(['linux', 'win32'])('on %s', (platform) => {
    test('the app keeps running while the icon setting is on', () => {
      expect(decideLastWindowClosed({ platform, sessionEnding: false, showIcon: true })).toBe(
        'stay',
      );
    });

    test('the app quits when the icon setting is off', () => {
      expect(decideLastWindowClosed({ platform, sessionEnding: false, showIcon: false })).toBe(
        'quit',
      );
    });

    test('the app quits while the OS session is ending', () => {
      expect(decideLastWindowClosed({ platform, sessionEnding: true, showIcon: true })).toBe(
        'quit',
      );
    });
  });
});

interface FakeWindow extends RelaunchWindowCandidate {
  name: string;
}

function fakeWindow(
  name: string,
  state: { destroyed?: boolean; visible?: boolean; minimized?: boolean },
): FakeWindow {
  return {
    name,
    isDestroyed: () => state.destroyed ?? false,
    isVisible: () => state.visible ?? false,
    isMinimized: () => state.minimized ?? false,
  };
}

describe('a second launch with no target', () => {
  test('reveals the most recently focused window ahead of other visible windows', () => {
    const editor = fakeWindow('editor', { visible: true });
    const note = fakeWindow('note', { visible: true });
    expect(
      decideRelaunch({
        lastFocusedWindow: note,
        windows: [editor, note],
        firstWindowShown: true,
        linkAnswerPending: false,
      }),
    ).toEqual({ action: 'reveal', window: note });
  });

  test('reveals a minimized most recently focused window', () => {
    const editor = fakeWindow('editor', { visible: true });
    const minimized = fakeWindow('minimized', { minimized: true });
    expect(
      decideRelaunch({
        lastFocusedWindow: minimized,
        windows: [editor, minimized],
        firstWindowShown: true,
        linkAnswerPending: false,
      }),
    ).toEqual({ action: 'reveal', window: minimized });
  });

  test('falls back to the first visible or minimized window when nothing was focused', () => {
    const loading = fakeWindow('loading', {});
    const minimized = fakeWindow('minimized', { minimized: true });
    const editor = fakeWindow('editor', { visible: true });
    expect(
      decideRelaunch({
        lastFocusedWindow: null,
        windows: [loading, minimized, editor],
        firstWindowShown: true,
        linkAnswerPending: false,
      }),
    ).toEqual({ action: 'reveal', window: minimized });
  });

  test('skips a destroyed or still-hidden focused window in favor of a visible one', () => {
    const editor = fakeWindow('editor', { visible: true });
    for (const stale of [
      fakeWindow('destroyed', { destroyed: true, visible: true }),
      fakeWindow('hidden', {}),
    ]) {
      expect(
        decideRelaunch({
          lastFocusedWindow: stale,
          windows: [editor],
          firstWindowShown: true,
          linkAnswerPending: false,
        }),
      ).toEqual({ action: 'reveal', window: editor });
    }
  });

  test('does nothing while every window is still hidden behind its show gate', () => {
    expect(
      decideRelaunch({
        lastFocusedWindow: null,
        windows: [fakeWindow('loading', {})],
        firstWindowShown: true,
        linkAnswerPending: false,
      }),
    ).toEqual({ action: 'none' });
  });

  test('opens a window with nothing to restore when no window exists after boot', () => {
    expect(
      decideRelaunch({
        lastFocusedWindow: null,
        windows: [],
        firstWindowShown: true,
        linkAnswerPending: false,
      }),
    ).toEqual({ action: 'open-window' });
  });

  test('opens a window when no window exists before the first window has shown and a link waits on the answer to its prompt', () => {
    expect(
      decideRelaunch({
        lastFocusedWindow: null,
        windows: [],
        firstWindowShown: false,
        linkAnswerPending: true,
      }),
    ).toEqual({ action: 'open-window' });
  });

  test('does nothing while every window is still hidden behind its show gate, even when a link waits on the answer to its prompt', () => {
    expect(
      decideRelaunch({
        lastFocusedWindow: null,
        windows: [fakeWindow('loading', {})],
        firstWindowShown: false,
        linkAnswerPending: true,
      }),
    ).toEqual({ action: 'none' });
  });

  test('does nothing when no window exists before the first window has shown', () => {
    expect(
      decideRelaunch({
        lastFocusedWindow: null,
        windows: [],
        firstWindowShown: false,
        linkAnswerPending: false,
      }),
    ).toEqual({ action: 'none' });
  });
});

describe('a windowless app follows the icon setting', () => {
  function windowlessApp(platform: NodeJS.Platform, iconShown: boolean | undefined) {
    let shown = iconShown;
    let windows = 0;
    const listeners = new Set<() => void>();
    const decisions: Array<{ action: string; showIcon: boolean; trigger: string }> = [];
    const follower = followWindowlessApp({
      platform,
      sessionEnding: () => false,
      windowCount: () => windows,
      iconSetting: {
        read: () => shown,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      decided: (action, showIcon, trigger) => decisions.push({ action, showIcon, trigger }),
    });
    return {
      decisions,
      closeEveryWindow() {
        windows = 0;
        follower.everyWindowClosed(shown ?? false);
      },
      openWindow() {
        windows = 1;
      },
      changeIcon(next: boolean | undefined) {
        shown = next;
        for (const listener of listeners) listener();
      },
    };
  }

  describe.each<NodeJS.Platform>(['linux', 'win32'])('on %s', (platform) => {
    test('the app quits when the icon turns off after every window closed', () => {
      const app = windowlessApp(platform, true);
      app.openWindow();
      app.closeEveryWindow();
      app.changeIcon(false);
      expect(app.decisions).toEqual([
        { action: 'stay', showIcon: true, trigger: 'windows-closed' },
        { action: 'quit', showIcon: false, trigger: 'icon-setting' },
      ]);
    });

    test.each([true, false])(
      'a settings notification that leaves the icon at %s after every window closed decides nothing again',
      (shown) => {
        const app = windowlessApp(platform, shown);
        app.openWindow();
        app.closeEveryWindow();
        app.changeIcon(shown);
        expect(app.decisions).toEqual([
          {
            action: shown ? 'stay' : 'quit',
            showIcon: shown,
            trigger: 'windows-closed',
          },
        ]);
      },
    );

    test('a settings notification that leaves the icon off after the icon setting quit the app decides nothing again', () => {
      const app = windowlessApp(platform, true);
      app.openWindow();
      app.closeEveryWindow();
      app.changeIcon(false);
      app.changeIcon(false);
      expect(app.decisions).toEqual([
        { action: 'stay', showIcon: true, trigger: 'windows-closed' },
        { action: 'quit', showIcon: false, trigger: 'icon-setting' },
      ]);
    });

    test('the app keeps running when the icon turns off while a window is open', () => {
      const app = windowlessApp(platform, true);
      app.openWindow();
      app.closeEveryWindow();
      app.openWindow();
      app.changeIcon(false);
      expect(app.decisions).toEqual([
        { action: 'stay', showIcon: true, trigger: 'windows-closed' },
      ]);
    });

    test('the icon setting decides nothing before the first window has closed', () => {
      const app = windowlessApp(platform, true);
      app.changeIcon(false);
      expect(app.decisions).toEqual([]);
    });

    test('an unanswered icon setting decides nothing', () => {
      const app = windowlessApp(platform, true);
      app.openWindow();
      app.closeEveryWindow();
      app.changeIcon(undefined);
      expect(app.decisions).toEqual([
        { action: 'stay', showIcon: true, trigger: 'windows-closed' },
      ]);
    });
  });
});
