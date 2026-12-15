import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { DEVICE_SETTINGS, type WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { settingsFileStore } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { createDeviceSettings } from '../../../cli/src/background-host/endpoint/device-settings.ts';
import { createDesktopPersonalSettings } from '../../src/main/desktop-personal-settings.ts';
import {
  SIGNED_OUT,
  startAnsweringEndpoint,
} from '../../src/main/endpoint-client/endpoint-client.test-helper.ts';
import { createMainSettingsClient } from '../../src/main/endpoint-client/main-endpoint-client.ts';
import { createTerminalManager, type PtyUtilityLike } from '../../src/main/terminal-manager.ts';
import type { OkPtyNotice } from '../../src/shared/bridge-contract.ts';
import type { SendableWebContents } from '../../src/shared/ipc-send.ts';
import {
  type PtyHostHandle,
  type PtyHostIncomingMessage,
  type PtyHostOutgoingMessage,
  type PtyProcessLike,
  setupPtyHost,
} from '../../src/utility/pty-host.ts';
import { createStartedTerminal } from '../support/terminal-create.test-helper.ts';

const WINDOWS_ENV = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\alice',
  LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
  PATH: 'C:\\Windows\\System32',
};
const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const INSTALLED = [PWSH, CMD, GIT_BASH];

const hostHandles: PtyHostHandle[] = [];
afterEach(() => {
  for (const handle of hostHandles.splice(0)) handle.killActive();
});

function savedOnThisComputer(text: string) {
  const home = mkdtempSync(join(tmpdir(), 'ok-desktop-terminal-shell-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  writeFileSync(join(paths.stateRoot, 'settings.yml'), text);
  const settings = createDesktopPersonalSettings({
    paths,
    translate: (source) => source,
    hasDeviceAuthority: true,
    applySpelling: () => undefined,
    refreshMenu: () => undefined,
    applyTheme: () => undefined,
    applyLanguage: () => undefined,
  });
  settings.start();
  return { settings, paths };
}

async function followHost(
  settings: ReturnType<typeof savedOnThisComputer>['settings'],
  paths: ReturnType<typeof savedOnThisComputer>['paths'],
) {
  let settingsChanged = () => {};
  const answering = await startAnsweringEndpoint(
    async () => SIGNED_OUT,
    {
      read: async () => ({ kind: 'settings' as const, settings: { settings: {} } }),
      change: async () => {
        throw new Error('unexpected account write');
      },
    },
    createDeviceSettings({
      settings: DEVICE_SETTINGS,
      store: settingsFileStore(thisComputersSettingsFile(paths)),
      changed: () => settingsChanged(),
    }),
  );
  const endpoint = answering.endpoint.value;
  const client = createMainSettingsClient(() => endpoint);
  const stop = settings.follow({
    endpoint: { current: () => endpoint, subscribe: () => () => undefined },
    client,
    changes: {
      onPersonalSettingsChanged: (listen) => {
        settingsChanged = listen;
        return () => {};
      },
    },
  });
  onTestFinished(stop);
  return client;
}

interface RecordingPty extends PtyProcessLike {
  readonly kills: number;
}

function recordingPty(): RecordingPty {
  let kills = 0;
  return {
    pid: 0,
    get kills() {
      return kills;
    },
    onData() {},
    onExit() {},
    write() {},
    resize() {},
    pause() {},
    resume() {},
    kill() {
      kills += 1;
    },
  };
}

function windowsPtyHost() {
  let deliver: ((event: { data: unknown }) => void) | null = null;
  const posted: PtyHostOutgoingMessage[] = [];
  const spawned: Array<{ file: string; cwd: string; pty: RecordingPty }> = [];
  const handle = setupPtyHost({
    parentPort: {
      on(_event, handler) {
        deliver = handler;
      },
      postMessage(value) {
        posted.push(value);
      },
    },
    spawn: (file, _args, options) => {
      const pty = recordingPty();
      spawned.push({ file, cwd: options.cwd, pty });
      return pty;
    },
    platform: 'win32',
    env: WINDOWS_ENV,
    shellExists: (path) => INSTALLED.includes(path),
    pathProbe: () => null,
    listDirectory: () => [],
    readCwds: () => new Map(),
  });
  hostHandles.push(handle);
  return {
    receive: (message: PtyHostIncomingMessage) => deliver?.({ data: message }),
    posted,
    spawned,
  };
}

class CapturingUtility {
  readonly sent: PtyHostIncomingMessage[] = [];
  postMessage(message: PtyHostIncomingMessage): void {
    this.sent.push(message);
  }
  on(): void {}
  kill(): boolean {
    return true;
  }
}

function terminalManager() {
  const utilities = new Map<number, CapturingUtility>();
  let nextId = 0;
  const manager = createTerminalManager({
    forkPtyHost: (windowId) => {
      const utility = new CapturingUtility();
      utilities.set(windowId, utility);
      return utility as unknown as PtyUtilityLike;
    },
    sendData: () => {},
    sendExit: () => {},
    newPtyId: () => `pty-${++nextId}`,
    setTimer: () => 0,
    clearTimer: () => {},
    logger: { warn: () => {}, info: () => {} },
  });
  const sentBy = (windowId: number) => {
    const utility = utilities.get(windowId);
    if (!utility) throw new Error(`no terminal host was started for window ${windowId}`);
    return utility.sent;
  };
  return { manager, sentBy };
}

const webContents: SendableWebContents = { send() {}, isDestroyed: () => false };

function newTab(
  manager: ReturnType<typeof terminalManager>['manager'],
  windowId: number,
  brainRoot: string,
  windowsShell: WindowsTerminalShell | undefined,
) {
  return createStartedTerminal(manager, {
    windowId,
    webContents,
    projectRoot: brainRoot,
    scope: null,
    cols: 80,
    rows: 24,
    windowsShell,
  });
}

describe('the shell saved on this computer reaches new Windows terminal tabs', () => {
  test('a saved Git Bash starts in a new tab', () => {
    const { settings } = savedOnThisComputer('terminal:\n  windowsShell: git_bash\n');
    const { manager, sentBy } = terminalManager();
    const host = windowsPtyHost();

    newTab(manager, 1, 'C:\\project', settings.terminalWindowsShell('win32'));
    for (const message of sentBy(1)) host.receive(message);

    expect(host.spawned.map((spawn) => spawn.file)).toEqual([GIT_BASH]);
    expect(host.posted).toContainEqual({
      type: 'shell-notice',
      ptyId: 'pty-1',
      notice: 'shell-resolved',
      shellFamily: 'bash',
    });
  });

  test('tabs in two brain folders start the same saved shell', () => {
    const { settings } = savedOnThisComputer('terminal:\n  windowsShell: cmd\n');
    const { manager, sentBy } = terminalManager();
    const alphaHost = windowsPtyHost();
    const betaHost = windowsPtyHost();

    newTab(manager, 1, 'C:\\work\\alpha', settings.terminalWindowsShell('win32'));
    newTab(manager, 2, 'C:\\work\\beta', settings.terminalWindowsShell('win32'));
    for (const message of sentBy(1)) alphaHost.receive(message);
    for (const message of sentBy(2)) betaHost.receive(message);

    expect(alphaHost.spawned.map(({ file, cwd }) => ({ file, cwd }))).toEqual([
      { file: CMD, cwd: 'C:\\work\\alpha' },
    ]);
    expect(betaHost.spawned.map(({ file, cwd }) => ({ file, cwd }))).toEqual([
      { file: CMD, cwd: 'C:\\work\\beta' },
    ]);
  });

  test('a shell picked while a tab is open leaves that tab running and starts in the next tab', async () => {
    const { settings, paths } = savedOnThisComputer('terminal:\n  windowsShell: cmd\n');
    const client = await followHost(settings, paths);
    const { manager, sentBy } = terminalManager();
    const host = windowsPtyHost();
    let delivered = 0;
    const deliver = () => {
      for (const message of sentBy(1).slice(delivered)) host.receive(message);
      delivered = sentBy(1).length;
    };

    newTab(manager, 1, 'C:\\project', settings.terminalWindowsShell('win32'));
    deliver();
    expect(host.spawned.map((spawn) => spawn.file)).toEqual([CMD]);

    const published = new Promise<void>((resolve) => {
      const stop = settings.subscribe('terminal.windowsShell', (reading) => {
        if (reading.value !== 'git_bash') return;
        stop();
        resolve();
      });
      onTestFinished(stop);
    });
    await client.device.settings.update({ set: { 'terminal.windowsShell': 'git_bash' } });
    await published;
    expect(settings.terminalWindowsShell('win32')).toBe('git_bash');
    newTab(manager, 1, 'C:\\project', settings.terminalWindowsShell('win32'));
    deliver();

    expect(host.spawned.map((spawn) => spawn.file)).toEqual([CMD, GIT_BASH]);
    expect(host.spawned[0]?.pty.kills).toBe(0);
    expect(
      sentBy(1).map((message) => ({
        type: message.type,
        ptyId: 'ptyId' in message ? message.ptyId : undefined,
        windowsShell: 'windowsShell' in message ? message.windowsShell : undefined,
      })),
    ).toEqual([
      { type: 'create', ptyId: 'pty-1', windowsShell: 'cmd' },
      { type: 'create', ptyId: 'pty-2', windowsShell: 'git_bash' },
    ]);
  });

  test('with Automatic saved a Windows tab carries no shell choice and starts the automatic shell', () => {
    const { settings } = savedOnThisComputer('terminal:\n  windowsShell: automatic\n');
    const { manager, sentBy } = terminalManager();
    const host = windowsPtyHost();

    newTab(manager, 1, 'C:\\project', settings.terminalWindowsShell('win32'));
    for (const message of sentBy(1)) host.receive(message);

    expect(sentBy(1)).toHaveLength(1);
    expect(sentBy(1)[0]).not.toHaveProperty('windowsShell');
    expect(host.spawned.map((spawn) => spawn.file)).toEqual([PWSH]);
  });

  test.each(['darwin', 'linux'] as const)(
    'a tab on %s carries no shell choice even with Git Bash saved',
    (platform) => {
      const { settings } = savedOnThisComputer('terminal:\n  windowsShell: git-bash\n');
      const { manager, sentBy } = terminalManager();

      newTab(manager, 1, '/Users/me/project', settings.terminalWindowsShell(platform));

      expect(sentBy(1)).toEqual([expect.objectContaining({ type: 'create', ptyId: 'pty-1' })]);
      expect(sentBy(1)[0]).not.toHaveProperty('windowsShell');
    },
  );
});

function loopedWindowsTerminals(installed: readonly string[]) {
  const pending: Array<() => void> = [];
  const settle = () => {
    while (pending.length > 0) pending.shift()?.();
  };
  const notices: Array<{ webContents: SendableWebContents; notice: OkPtyNotice }> = [];
  const spawned = new Map<number, string[]>();
  let nextId = 0;
  const manager = createTerminalManager({
    forkPtyHost: (windowId) => {
      const listeners: Array<(message: unknown) => void> = [];
      let deliver: ((event: { data: unknown }) => void) | null = null;
      const files: string[] = [];
      spawned.set(windowId, files);
      const handle = setupPtyHost({
        parentPort: {
          on(_event, handler) {
            deliver = handler;
          },
          postMessage(value) {
            pending.push(() => {
              for (const listen of listeners) listen(value);
            });
          },
        },
        spawn: (file) => {
          files.push(file);
          return recordingPty();
        },
        platform: 'win32',
        env: WINDOWS_ENV,
        shellExists: (path) => installed.includes(path),
        pathProbe: () => null,
        listDirectory: () => [],
        readCwds: () => new Map(),
      });
      hostHandles.push(handle);
      const utility = {
        postMessage(message: PtyHostIncomingMessage) {
          pending.push(() => deliver?.({ data: message }));
        },
        on(event: string, cb: (message: unknown) => void) {
          if (event === 'message') listeners.push(cb);
        },
        kill: () => true,
      };
      return utility as unknown as PtyUtilityLike;
    },
    sendData: () => {},
    sendExit: () => {},
    sendNotice: (target, notice) => notices.push({ webContents: target, notice }),
    newPtyId: () => `pty-${++nextId}`,
    setTimer: () => 0,
    clearTimer: () => {},
    logger: { warn: () => {}, info: () => {} },
  });
  const spawnedIn = (windowId: number) => spawned.get(windowId) ?? [];
  return { manager, notices, settle, spawnedIn };
}

function windowContents(): SendableWebContents {
  return { send() {}, isDestroyed: () => false };
}

describe('a saved shell that is not on this computer', () => {
  test('tells only the tab that fell back, in the window that owns it', () => {
    const { settings } = savedOnThisComputer('terminal:\n  windowsShell: git-bash\n');
    const { manager, notices, settle, spawnedIn } = loopedWindowsTerminals([PWSH, CMD]);
    const first = windowContents();
    const second = windowContents();
    const tab = (
      windowId: number,
      target: SendableWebContents,
      shell: WindowsTerminalShell | undefined,
    ) =>
      createStartedTerminal(manager, {
        windowId,
        webContents: target,
        projectRoot: 'C:\\project',
        scope: null,
        cols: 80,
        rows: 24,
        windowsShell: shell,
      });

    tab(1, first, settings.terminalWindowsShell('win32'));
    tab(1, first, undefined);
    tab(2, second, 'cmd');
    settle();

    expect(spawnedIn(1)).toEqual([PWSH, PWSH]);
    expect(spawnedIn(2)).toEqual([CMD]);
    expect(notices.filter(({ notice }) => notice.notice === 'chosen-shell-unavailable')).toEqual([
      {
        webContents: first,
        notice: { ptyId: 'pty-1', notice: 'chosen-shell-unavailable', chosenShell: 'git_bash' },
      },
    ]);
    expect(notices).toContainEqual({
      webContents: first,
      notice: { ptyId: 'pty-1', notice: 'shell-resolved', shellFamily: 'powershell' },
    });
  });
});
