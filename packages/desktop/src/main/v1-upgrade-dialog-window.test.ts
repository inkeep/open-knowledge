import { describe, expect, test } from 'vitest';

import type { SettingsWindowKind } from './settings-surface.ts';
import { deliverToV1UpgradeDialogWindow } from './v1-upgrade-dialog-window.ts';

interface StubWindow {
  name: string;
  kind: SettingsWindowKind;
  calls: string[];
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
}

interface StubProjectsWindow {
  name: string;
  finishLoading(): void;
  webContents: { once(event: 'did-finish-load', listener: () => void): void };
}

function stubWindow(name: string, kind: SettingsWindowKind, minimized = false): StubWindow {
  const calls: string[] = [];
  return {
    name,
    kind,
    calls,
    isMinimized: () => minimized,
    restore: () => {
      calls.push('restore');
    },
    focus: () => {
      calls.push('focus');
    },
  };
}

function stubProjectsWindow(): StubProjectsWindow {
  const listeners: (() => void)[] = [];
  return {
    name: 'new projects window',
    finishLoading: () => {
      for (const listener of listeners.splice(0)) listener();
    },
    webContents: {
      once: (_event, listener) => {
        listeners.push(listener);
      },
    },
  };
}

function requestDialog(focused: StubWindow | null, all: readonly StubWindow[]) {
  const delivered: string[] = [];
  const opened: StubProjectsWindow[] = [];
  deliverToV1UpgradeDialogWindow(
    {
      kindOf: (win) => win.kind,
      getFocusedWindow: () => focused,
      getAllWindows: () => all,
      openNavigator: () => {
        const projects = stubProjectsWindow();
        opened.push(projects);
        return projects;
      },
    },
    (win) => {
      delivered.push(win.name);
    },
  );
  return { delivered, opened };
}

describe('the window Check for Updates asks to open the 1.0 dialog', () => {
  test.for([
    ['project', 'editor'],
    ['projects', 'navigator'],
    ['note', 'note'],
    ['terminal', 'terminal'],
  ] as const)(
    'a focused %s window gets the request and focus stays where it is',
    ([name, kind]) => {
      const other = stubWindow('other project', 'editor');
      const focused = stubWindow(name, kind);

      const { delivered, opened } = requestDialog(focused, [other, focused]);

      expect(delivered).toEqual([name]);
      expect(opened).toEqual([]);
      expect([...focused.calls, ...other.calls]).toEqual([]);
    },
  );

  test.for([
    { minimized: false, broughtForward: ['focus'] },
    { minimized: true, broughtForward: ['restore', 'focus'] },
  ])(
    'with a deck focused, the project window behind it gets the request and is brought forward (minimized: $minimized)',
    ({ minimized, broughtForward }) => {
      const deck = stubWindow('deck', 'other');
      const project = stubWindow('project', 'editor', minimized);

      const { delivered, opened } = requestDialog(deck, [deck, project]);

      expect(delivered).toEqual(['project']);
      expect(project.calls).toEqual(broughtForward);
      expect(deck.calls).toEqual([]);
      expect(opened).toEqual([]);
    },
  );

  test.for([
    { minimized: false, broughtForward: ['focus'] },
    { minimized: true, broughtForward: ['restore', 'focus'] },
  ])(
    'with no window focused, the first window that runs the app gets the request and is brought forward (minimized: $minimized)',
    ({ minimized, broughtForward }) => {
      const deck = stubWindow('deck', 'other');
      const note = stubWindow('note', 'note', minimized);
      const project = stubWindow('project', 'editor', minimized);

      const { delivered, opened } = requestDialog(null, [deck, note, project]);

      expect(delivered).toEqual(['note']);
      expect(note.calls).toEqual(broughtForward);
      expect([...deck.calls, ...project.calls]).toEqual([]);
      expect(opened).toEqual([]);
    },
  );

  test.for([
    { situation: 'only a focused deck is open', focused: 'deck', windows: ['deck'] },
    { situation: 'only the uninstall window is open', focused: null, windows: ['uninstall'] },
    { situation: 'no window is open', focused: null, windows: [] },
  ] as const)(
    'when $situation, the projects window opens and gets the request once it has loaded',
    ({ focused, windows }) => {
      const open = windows.map((name) => stubWindow(name, 'other'));
      const focusedWindow = open.find((win) => win.name === focused) ?? null;

      const { delivered, opened } = requestDialog(focusedWindow, open);

      expect(opened).toHaveLength(1);
      expect(delivered).toEqual([]);
      opened[0]?.finishLoading();
      expect(delivered).toEqual(['new projects window']);
      expect(open.flatMap((win) => win.calls)).toEqual([]);
    },
  );
});
