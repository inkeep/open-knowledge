import { onTestFinished } from 'vitest';
import {
  type AppShutdownCause,
  createTerminalManager,
  type PtyUtilityLike,
  type TerminalManager,
  type TerminalSessionEnd,
} from '../../src/main/terminal-manager.ts';
import type { SendableWebContents } from '../../src/shared/ipc-send.ts';
import {
  type PtyProcessLike,
  type PtySpawnOptions,
  setupPtyHost,
} from '../../src/utility/pty-host.ts';
import { createStartedTerminal, startedPtyId } from './terminal-create.test-helper.ts';

export const PLATFORMS = {
  darwin: {
    env: { HOME: '/Users/someone', SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' },
    cwd: '/Users/someone',
  },
  linux: {
    env: { HOME: '/home/someone', SHELL: '/bin/bash', PATH: '/usr/bin:/bin' },
    cwd: '/home/someone',
  },
  win32: {
    env: {
      USERPROFILE: 'C:\\Users\\someone',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      Path: 'C:\\Windows\\System32',
    },
    cwd: 'C:\\Users\\someone',
  },
} as const;

export type Platform = keyof typeof PLATFORMS;

export type TerminalCreate = Parameters<TerminalManager['create']>[0];

type PtyExitEvent = { exitCode: number | undefined; signal?: number };

interface InertPty {
  readonly pty: PtyProcessLike;
  readonly kills: string[];
  exit(event: PtyExitEvent): void;
}

const SIGHUP_NUMBER = 1;

function inertPty(): InertPty {
  const exitListeners: Array<(event: PtyExitEvent) => void> = [];
  const kills: string[] = [];
  let exited = false;
  const exit = (event: PtyExitEvent): void => {
    if (exited) return;
    exited = true;
    queueMicrotask(() => {
      for (const listener of exitListeners) listener(event);
    });
  };
  const pty: PtyProcessLike = {
    pid: 4242,
    onData() {},
    onExit(listener) {
      exitListeners.push(listener);
    },
    write() {},
    resize() {},
    kill(signal) {
      kills.push(signal ?? 'default');
      exit({ exitCode: 0, signal: SIGHUP_NUMBER });
    },
    pause() {},
    resume() {},
  };
  return { pty, kills, exit };
}

export function desktopTerminals(
  platform: Platform,
  inherited: Record<string, string> = {},
  machine: { readonly env: Record<string, string>; readonly cwd: string } = PLATFORMS[platform],
  onSessionEnded: (end: TerminalSessionEnd) => void = () => {},
) {
  const spawns: Array<{
    file: string;
    args: string[] | string;
    options: PtySpawnOptions;
    pty: InertPty;
  }> = [];
  const { env } = machine;
  const host = (): PtyUtilityLike => {
    let deliver: ((event: { data: unknown }) => void) | null = null;
    const toManager: Array<(message: unknown) => void> = [];
    const onHostExit: Array<(code: number | null) => void> = [];
    const handle = setupPtyHost({
      parentPort: {
        on(_event, handler) {
          deliver = handler;
        },
        postMessage(message) {
          const copy = structuredClone(message);
          queueMicrotask(() => {
            for (const listener of toManager) listener(copy);
          });
        },
      },
      spawn(file, args, options) {
        const pty = inertPty();
        spawns.push({ file, args, options, pty });
        return pty.pty;
      },
      exitHost(code) {
        queueMicrotask(() => {
          for (const listener of onHostExit) listener(code);
        });
      },
      env: { ...env, ...inherited },
      platform,
      shellExists: () => platform !== 'win32',
      pathProbe: () => null,
      listDirectory: () => [],
      materializeSupportFile: () => {},
      readCwds: () => new Map(),
    });
    onTestFinished(() => handle.killActive());
    const utility = {
      postMessage(message: unknown) {
        deliver?.({ data: structuredClone(message) });
      },
      on(event: 'message' | 'exit', listener: (arg: never) => void) {
        if (event === 'message') toManager.push(listener as (message: unknown) => void);
        else onHostExit.push(listener as (code: number | null) => void);
      },
      kill: () => true,
    };
    return utility as unknown as PtyUtilityLike;
  };
  let next = 0;
  const shells = new Map<string, InertPty>();
  const ended: TerminalSessionEnd[] = [];
  const endWaiters: Array<{ ptyId: string; resolve: (end: TerminalSessionEnd) => void }> = [];
  const manager = createTerminalManager({
    forkPtyHost: host,
    sendData: () => {},
    sendExit: () => {},
    newPtyId: () => `pty-${++next}`,
    setTimer: () => 0,
    clearTimer: () => {},
    logger: { warn: () => {}, info: () => {} },
    onSessionEnded(end) {
      ended.push(end);
      onSessionEnded(end);
      for (const waiter of endWaiters) if (waiter.ptyId === end.ptyId) waiter.resolve(end);
    },
  });
  const webContents: SendableWebContents = { send() {}, isDestroyed: () => false };
  const createRequest = (request: Partial<TerminalCreate>) =>
    ({
      windowId: 1,
      webContents,
      scope: null,
      cols: 80,
      rows: 24,
      projectRoot: null,
      cwd: machine.cwd,
      ...request,
    }) as TerminalCreate;
  const start = (request: Partial<TerminalCreate> = {}) => {
    const before = spawns.length;
    const created = createStartedTerminal(manager, createRequest(request));
    const spawned = spawns[before];
    if (spawned === undefined) throw new Error('the terminal started no shell');
    const ptyId = startedPtyId(created);
    shells.set(ptyId, spawned.pty);
    return { ...spawned, ptyId };
  };
  const reserve = (request: Partial<TerminalCreate> = {}) =>
    startedPtyId(manager.create(createRequest(request)));
  const open = (request: Partial<TerminalCreate> = {}) => start(request).options.env;
  const ptyOf = (ptyId: string): InertPty => {
    const shell = shells.get(ptyId);
    if (shell === undefined) throw new Error(`no shell was started for ${ptyId}`);
    return shell;
  };
  const endOf = (ptyId: string): Promise<TerminalSessionEnd> => {
    const reported = ended.find((end) => end.ptyId === ptyId);
    if (reported !== undefined) return Promise.resolve(reported);
    return new Promise((resolve) => endWaiters.push({ ptyId, resolve }));
  };
  return {
    open,
    start,
    reserve,
    ended,
    endOf,
    kills: (ptyId: string): readonly string[] => ptyOf(ptyId).kills,
    exitShell: (ptyId: string, exitCode = 0) => ptyOf(ptyId).exit({ exitCode }),
    kill: (ptyId: string) => manager.kill({ windowId: 1, ptyId }),
    closeWindow: () => manager.killForWindow(1),
    quit: (cause: AppShutdownCause) => manager.killAll(cause),
  };
}
