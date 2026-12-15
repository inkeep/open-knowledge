import { afterEach, describe, expect, test } from 'vitest';
import { createTerminalManager, type PtyUtilityLike } from '../../src/main/terminal-manager.ts';
import { resolveTerminalStart } from '../../src/main/terminal-start.ts';
import {
  getTerminalWindowContext,
  registerTerminalWindow,
  unregisterTerminalWindow,
} from '../../src/main/terminal-window-registry.ts';
import type { SendableWebContents } from '../../src/shared/ipc-send.ts';
import { createStartedTerminal } from '../support/terminal-create.test-helper.ts';

const BRAIN = '/Users/me/proj';
const HOME = '/Users/me';

class FakeHost {
  posted: Array<Record<string, unknown>> = [];
  postMessage(m: Record<string, unknown>): void {
    this.posted.push(m);
  }
  on(): void {}
  kill(): boolean {
    return true;
  }
}

function makeWebContents(): SendableWebContents {
  return { send() {}, isDestroyed: () => false };
}

function makeManager() {
  const forked: FakeHost[] = [];
  let idn = 0;
  const mgr = createTerminalManager({
    forkPtyHost: () => {
      const h = new FakeHost();
      forked.push(h);
      return h as unknown as PtyUtilityLike;
    },
    sendData: () => {},
    sendExit: () => {},
    newPtyId: () => `pty-${++idn}`,
    setTimer: () => 0,
    clearTimer: () => {},
    logger: { warn: () => {}, info: () => {} },
  });
  return { mgr, forked };
}

async function terminalWindowPlace(windowId: number) {
  const start = await resolveTerminalStart({
    editorRoot: null,
    terminalWindow: getTerminalWindowContext(windowId),
    launchCli: undefined,
    savedCwd: async () => undefined,
    windowBrain: null,
    sessions: {
      clearLeftovers: async () => {},
      open: async () => {
        throw new Error('a plain shell opens no session');
      },
      signIn: async () => {
        throw new Error('a plain shell writes no sign-in file');
      },
      codexCommand: async () => {
        throw new Error('a plain shell writes no codex command');
      },
      release: () => {},
    },
    agentSession: async () => {
      throw new Error('a plain shell prepares no session folder');
    },
    brainPin: () => ({}),
    commandFolders: async () => [],
    log: { warn: () => {} },
  });
  if (!start.ok) throw new Error(`terminal window ${windowId} has no start: ${start.reason}`);
  return start.place;
}

const WIN_BOUND = 80_001;
const WIN_HOME = 80_002;
const WIN_A = 80_003;
const WIN_B = 80_004;

afterEach(() => {
  for (const id of [WIN_BOUND, WIN_HOME, WIN_A, WIN_B]) unregisterTerminalWindow(id);
});

describe('terminal window ok:pty:create cwd resolution (seam 7 / D10)', () => {
  test('a project-bound terminal window spawns a live PTY at its registered brain root', async () => {
    registerTerminalWindow(WIN_BOUND, {
      root: { kind: 'brain-folder', folder: BRAIN },
      projectName: 'proj',
    });
    const place = await terminalWindowPlace(WIN_BOUND);
    expect(place).toEqual({ projectRoot: BRAIN });

    const { mgr, forked } = makeManager();
    const result = createStartedTerminal(mgr, {
      windowId: WIN_BOUND,
      webContents: makeWebContents(),
      ...place,
      scope: null,
      cols: 80,
      rows: 24,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a live PTY');
    expect(forked).toHaveLength(1);
    expect(forked[0]?.posted).toContainEqual({
      type: 'create',
      ptyId: result.ptyId,
      cwd: BRAIN,
      cols: 80,
      rows: 24,
    });
  });

  test('a terminal window opened in the home directory spawns its shell there and reports no brain folder', async () => {
    registerTerminalWindow(WIN_HOME, {
      root: { kind: 'home', folder: HOME },
      projectName: 'Team Notes',
    });
    const place = await terminalWindowPlace(WIN_HOME);

    const { mgr, forked } = makeManager();
    const result = createStartedTerminal(mgr, {
      windowId: WIN_HOME,
      webContents: makeWebContents(),
      scope: null,
      cols: 80,
      rows: 24,
      ...place,
    });

    expect(result).toMatchObject({ ok: true, folder: null });
    expect(forked[0]?.posted).toContainEqual(
      expect.objectContaining({ type: 'create', cwd: HOME }),
    );
  });

  test('multiple terminal windows for the same project each fork their own PTY host', async () => {
    registerTerminalWindow(WIN_A, {
      root: { kind: 'brain-folder', folder: BRAIN },
      projectName: 'proj',
    });
    registerTerminalWindow(WIN_B, {
      root: { kind: 'brain-folder', folder: BRAIN },
      projectName: 'proj',
    });
    const { mgr, forked } = makeManager();

    const a = createStartedTerminal(mgr, {
      windowId: WIN_A,
      webContents: makeWebContents(),
      ...(await terminalWindowPlace(WIN_A)),
      cols: 80,
      rows: 24,
    });
    const b = createStartedTerminal(mgr, {
      windowId: WIN_B,
      webContents: makeWebContents(),
      ...(await terminalWindowPlace(WIN_B)),
      cols: 80,
      rows: 24,
    });

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(forked).toHaveLength(2);
  });
});
