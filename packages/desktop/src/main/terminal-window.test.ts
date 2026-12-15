import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import type { AgentWindowBrain } from './agents/agent-brain.ts';
import type { ShownBrain } from './agents/window-agent-brain.ts';
import type { TerminalRoot } from './brain-folder.ts';
import type { TerminalReaper } from './terminal-lifecycle.ts';
import type { AppShutdownCause } from './terminal-manager.ts';
import {
  brainWindowTerminalContext,
  resolveTerminalWindowBrain,
  terminalWindowTitle,
  trackTerminalWindow,
} from './terminal-window.ts';
import {
  getTerminalWindowContext,
  type TerminalWindowContext,
  unregisterTerminalWindow,
} from './terminal-window-registry.ts';

const BRAIN: TerminalWindowContext = {
  root: { kind: 'brain-folder', folder: '/Users/me/project' },
  projectName: 'project',
};

const WINDOW_IDS = [70_001, 70_002, 70_003];

afterEach(() => {
  for (const id of WINDOW_IDS) unregisterTerminalWindow(id);
});

function terminalWindowStandIn(id: number) {
  const closedHandlers: Array<() => void> = [];
  const reaped: number[] = [];
  const terminalReaper = {
    noteAppShutdown: (_cause: AppShutdownCause) => {},
    withdrawAppShutdown: () => {},
    killForWindow: (windowId: number) => {
      reaped.push(windowId);
    },
    killAll: () => Promise.resolve(),
  } satisfies TerminalReaper;
  const window = {
    id,
    on: (_event: 'closed', listener: () => void) => {
      closedHandlers.push(listener);
    },
  };
  return {
    window,
    terminalReaper,
    reaped,
    close: () => {
      for (const listener of closedHandlers) listener();
    },
  };
}

describe('a pop-out terminal window', () => {
  test('keeps the folder its shells start in until it closes, then ends them', () => {
    const standIn = terminalWindowStandIn(70_001);
    trackTerminalWindow(standIn.window, {
      terminalReaper: standIn.terminalReaper,
      project: BRAIN,
    });
    expect(getTerminalWindowContext(70_001)).toEqual(BRAIN);

    standIn.close();

    expect(standIn.reaped).toEqual([70_001]);
    expect(getTerminalWindowContext(70_001)).toBeUndefined();
  });

  test('two windows for one brain are independent', () => {
    const first = terminalWindowStandIn(70_001);
    const second = terminalWindowStandIn(70_002);
    trackTerminalWindow(first.window, { terminalReaper: first.terminalReaper, project: BRAIN });
    trackTerminalWindow(second.window, { terminalReaper: second.terminalReaper, project: BRAIN });

    first.close();

    expect(getTerminalWindowContext(70_001)).toBeUndefined();
    expect(getTerminalWindowContext(70_002)).toEqual(BRAIN);
  });

  test('is titled with its brain name', () => {
    expect(terminalWindowTitle(BRAIN)).toBe('OpenKnowledge Terminal — project');
  });

  test("opened from This Mac's Home, which has no name, is titled without a trailing separator", () => {
    expect(
      terminalWindowTitle({ root: { kind: 'home', folder: '/Users/me' }, projectName: '' }),
    ).toBe('OpenKnowledge Terminal');
  });
});

describe('New Terminal Window from a terminal window', () => {
  interface FocusedWindow {
    readonly id: number;
    editor?: {
      readonly projectName: string;
      readonly terminalRoot: TerminalRoot;
      readonly brain?: AgentWindowBrain;
    };
  }

  function openTerminalFrom(focused: FocusedWindow, newWindowId: number) {
    const brain = resolveTerminalWindowBrain(focused, {
      isTerminalAvailable: () => true,
      getEditorContext: (win) => win.editor,
      getTerminalContext: (win) => getTerminalWindowContext(win.id),
    });
    if (brain === undefined) throw new Error('New Terminal Window found no project');
    const standIn = terminalWindowStandIn(newWindowId);
    trackTerminalWindow(standIn.window, { terminalReaper: standIn.terminalReaper, project: brain });
    return { window: { id: newWindowId }, project: brain };
  }

  test.each<[string, { readonly projectName: string; readonly terminalRoot: TerminalRoot }]>([
    [
      'a single-file window',
      {
        projectName: 'draft.md',
        terminalRoot: { kind: 'brain-folder', folder: '/Users/me/Downloads' },
      },
    ],
    [
      'a Cloud brain window whose name differs from its synced folder',
      {
        projectName: 'Team Notes',
        terminalRoot: { kind: 'brain-folder', folder: '/Users/me/OpenKnowledge/team-notes' },
      },
    ],
    [
      'a Cloud brain window without folder sync',
      { projectName: 'Team Notes', terminalRoot: { kind: 'home', folder: '/Users/me' } },
    ],
  ])(
    'keeps the name and start folder %s gave the first terminal, terminal after terminal',
    (_label, editor) => {
      const first = openTerminalFrom({ id: 70_000, editor }, 70_001);
      const second = openTerminalFrom(first.window, 70_002);
      const third = openTerminalFrom(second.window, 70_003);

      const expected = { root: editor.terminalRoot, projectName: editor.projectName };
      expect([first.project, second.project, third.project]).toEqual([
        expected,
        expected,
        expected,
      ]);
      expect(getTerminalWindowContext(70_003)).toEqual(expected);
      expect(terminalWindowTitle(third.project)).toBe(
        `OpenKnowledge Terminal — ${editor.projectName}`,
      );
    },
  );

  test('stays tied to the Cloud brain it was opened from, terminal after terminal, after the window it was opened from shows another brain', () => {
    const teamNotes: AgentWindowBrain = {
      identity: { kind: 'cloud', workspaceId: 'wsp_1', projectId: 'brn_1' },
      name: 'Team Notes',
      folder: null,
      cloudOrigin: 'https://cloud.example',
    };
    const source: FocusedWindow = {
      id: 70_000,
      editor: {
        projectName: 'Team Notes',
        terminalRoot: { kind: 'home', folder: '/Users/me' },
        brain: teamNotes,
      },
    };

    const first = openTerminalFrom(source, 70_001);
    source.editor = {
      projectName: 'Recipes',
      terminalRoot: { kind: 'brain-folder', folder: '/Users/me/Recipes' },
      brain: {
        ...teamNotes,
        identity: { kind: 'cloud', workspaceId: 'wsp_1', projectId: 'brn_2' },
        name: 'Recipes',
      },
    };
    const second = openTerminalFrom(first.window, 70_002);

    const expected = {
      root: { kind: 'home', folder: '/Users/me' },
      projectName: 'Team Notes',
      brain: teamNotes,
    };
    expect([getTerminalWindowContext(70_001), getTerminalWindowContext(70_002)]).toEqual([
      expected,
      expected,
    ]);
    expect(second.project.brain).toBe(teamNotes);
  });
});

describe('resolveTerminalWindowBrain', () => {
  interface FakeWindow {
    readonly editor?: { readonly projectName: string; readonly terminalRoot: TerminalRoot | null };
    readonly terminal?: TerminalWindowContext;
  }

  function resolve(focused: FakeWindow | null, terminalAvailable = true) {
    return resolveTerminalWindowBrain(focused, {
      isTerminalAvailable: () => terminalAvailable,
      getEditorContext: (win) => win.editor,
      getTerminalContext: (win) => win.terminal,
    });
  }

  const localBrain: FakeWindow = {
    editor: {
      projectName: 'proj',
      terminalRoot: { kind: 'brain-folder', folder: '/Users/me/proj' },
    },
  };
  const cloudWithSyncedFolder: FakeWindow = {
    editor: {
      projectName: 'Team Notes',
      terminalRoot: { kind: 'brain-folder', folder: '/Users/me/Team Notes' },
    },
  };
  const cloudWithoutSyncedFolder: FakeWindow = {
    editor: { projectName: 'Team Notes', terminalRoot: { kind: 'home', folder: '/Users/me' } },
  };
  const brainWithoutTerminalRoot: FakeWindow = {
    editor: { projectName: 'Notes', terminalRoot: null },
  };
  const singleFile: FakeWindow = {
    editor: {
      projectName: 'draft.md',
      terminalRoot: { kind: 'brain-folder', folder: '/Users/me/Downloads' },
    },
  };
  const brainTerminal: FakeWindow = {
    terminal: { root: { kind: 'brain-folder', folder: '/Users/me/proj' }, projectName: 'proj' },
  };
  const homeTerminal: FakeWindow = {
    terminal: { root: { kind: 'home', folder: '/Users/me' }, projectName: 'Team Notes' },
  };
  const brainNavigator: FakeWindow = {};
  const launcher: FakeWindow = {};

  test('a local brain window opens a terminal for its brain', () => {
    expect(resolve(localBrain)).toEqual({
      root: { kind: 'brain-folder', folder: '/Users/me/proj' },
      projectName: 'proj',
    });
  });

  test('a Cloud brain window with a synced folder opens a terminal in that folder', () => {
    expect(resolve(cloudWithSyncedFolder)).toEqual({
      root: { kind: 'brain-folder', folder: '/Users/me/Team Notes' },
      projectName: 'Team Notes',
    });
  });

  test('a Cloud project window without a synced folder opens a terminal named for the brain whose shells start in the home directory', () => {
    const project = resolve(cloudWithoutSyncedFolder);
    expect(project).toEqual({
      root: { kind: 'home', folder: '/Users/me' },
      projectName: 'Team Notes',
    });
    if (project === undefined) throw new Error('expected a terminal window project');
    expect(terminalWindowTitle(project)).toBe('OpenKnowledge Terminal — Team Notes');
  });

  test("a single-file window opens a terminal in the file's folder", () => {
    expect(resolve(singleFile)?.root).toEqual({
      kind: 'brain-folder',
      folder: '/Users/me/Downloads',
    });
  });

  test('a terminal window with a brain opens another terminal for the same brain', () => {
    expect(resolve(brainTerminal)).toEqual({
      root: { kind: 'brain-folder', folder: '/Users/me/proj' },
      projectName: 'proj',
    });
  });

  test('a terminal window opened in the home directory opens another one there for the same brain', () => {
    expect(resolve(homeTerminal)).toEqual({
      root: { kind: 'home', folder: '/Users/me' },
      projectName: 'Team Notes',
    });
  });

  test('an editor context wins over a terminal context on the same window', () => {
    expect(
      resolve({
        ...brainTerminal,
        editor: {
          projectName: 'editor',
          terminalRoot: { kind: 'brain-folder', folder: '/Users/me/editor' },
        },
      })?.root,
    ).toEqual({ kind: 'brain-folder', folder: '/Users/me/editor' });
  });

  test.each([
    ['the Project Navigator', brainNavigator],
    ['a launcher window', launcher],
  ])('%s, which has no brain, opens no terminal', (_label, focused) => {
    expect(resolve(focused)).toBeUndefined();
  });

  test('no focused window (every window closed) opens no terminal', () => {
    expect(resolve(null)).toBeUndefined();
  });

  test('a brain window with nowhere for a terminal to start opens no terminal', () => {
    expect(resolve(brainWithoutTerminalRoot)).toBeUndefined();
  });

  test.each([
    ['a local project window', localBrain],
    ['a Cloud project window with a synced folder', cloudWithSyncedFolder],
    ['a Cloud project window without a synced folder', cloudWithoutSyncedFolder],
    ['a single-file window', singleFile],
    ['a terminal window with a project', brainTerminal],
    ['a terminal window opened in the home directory', homeTerminal],
  ])('%s opens no terminal while the terminal is unavailable', (_label, focused) => {
    expect(resolve(focused, false)).toBeUndefined();
  });
});

describe('what a brain window hands the terminal window opened from it', () => {
  const server = parseCloudServer('https://cloud.example');
  const cloudId = parseCloudBrainId('11111111-1111-4111-8111-111111111111');
  const deviceId = parseDeviceBrainId('33333333-3333-4333-8333-333333333333');
  if (server === undefined || cloudId === undefined || deviceId === undefined) {
    throw new Error('fixture identities must parse');
  }
  const signedIn = { status: 'signed-in', cloudOrigin: server, accountId: 'acct_1' } as const;
  const home: TerminalRoot = { kind: 'home', folder: '/Users/me' };

  test('a local brain window names the terminal window for its folder and hands it no brain', () => {
    const local: ShownBrain = {
      brain: { host: 'device', brainId: deviceId },
      workspaceId: null,
      name: null,
      folder: '/Users/me/Notes',
    };
    const root: TerminalRoot = { kind: 'brain-folder', folder: '/Users/me/Notes' };

    expect(brainWindowTerminalContext(local, undefined, signedIn, root)).toEqual({
      projectName: 'Notes',
      terminalRoot: root,
    });
  });

  test('a Cloud brain window names the terminal window for the brain and hands it that brain', () => {
    const cloud: ShownBrain = {
      brain: { host: 'cloud', server, brainId: cloudId },
      workspaceId: 'wsp_1',
      name: 'Team Notes',
      folder: null,
    };

    expect(brainWindowTerminalContext(cloud, undefined, signedIn, home)).toEqual({
      projectName: 'Team Notes',
      terminalRoot: home,
      brain: {
        identity: { kind: 'cloud', workspaceId: 'wsp_1', projectId: cloudId },
        name: 'Team Notes',
        folder: null,
        cloudOrigin: server,
      },
    });
  });
});
