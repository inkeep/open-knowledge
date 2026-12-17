import { type ChildProcess, fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type BrainChecks, type BrainChecksOptions, createBrainChecks } from './ask.ts';
import { BRAIN_CHECK_HELPER_COMMAND } from './helper-command.ts';

export const BUILT_CLI_ENTRY = resolve(import.meta.dirname, '../../dist/cli.mjs');

export interface HelperEntry {
  readonly entry: string;
  readonly args: readonly string[];
}

export const BUILT_HELPER: HelperEntry = {
  entry: BUILT_CLI_ENTRY,
  args: [BRAIN_CHECK_HELPER_COMMAND],
};

export interface HeldBrainChecks {
  readonly checks: BrainChecks;
  readonly children: readonly ChildProcess[];
  close(): Promise<void>;
}

export function heldBrainChecks(
  options: Omit<BrainChecksOptions, 'fork'> & {
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly helper?: HelperEntry;
  },
): HeldBrainChecks {
  const helper = options.helper ?? BUILT_HELPER;
  const children: ChildProcess[] = [];
  const checks = createBrainChecks({
    ...options,
    fork: () => {
      const child = fork(helper.entry, [...helper.args], {
        execPath: process.execPath,
        execArgv: [],
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      children.push(child);
      return child;
    },
  });
  return {
    checks,
    children,
    async close() {
      await checks.close();
      await Promise.all(children.map(ended));
    },
  };
}

export async function ended(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

export function inProcessHost(home: string): {
  readonly brainCheckHelper: HelperEntry;
  readonly env: NodeJS.ProcessEnv;
} {
  return {
    brainCheckHelper: BUILT_HELPER,
    env: { ...process.env, HOME: home, USERPROFILE: home, OK_DESKTOP_HOST_DEVICE: undefined },
  };
}

export const STAND_IN_HELPER: HelperEntry = {
  entry: resolve(import.meta.dirname, 'stand-in.test-helper.ts'),
  args: [],
};

export interface Engaged {
  release(): void;
  readerGone(): Promise<void>;
}

export interface HeldRead {
  readonly path: string;
  engaged(): Promise<Engaged>;
  answerEveryRead(): void;
  close(): Promise<void>;
}

const ENGAGE_LIMIT_MS = 60_000;

async function fifoReaderGone(path: string): Promise<void> {
  const deadline = Date.now() + ENGAGE_LIMIT_MS;
  for (;;) {
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENXIO') return;
      throw error;
    }
    if (Date.now() > deadline) throw new Error('the held path still has a reader');
    await delay(10);
  }
}

async function fifoRead(dir: string): Promise<HeldRead> {
  const path = join(dir, `held-${randomUUID()}`);
  const made = spawnSync('mkfifo', [path]);
  if (made.status !== 0) throw new Error(`mkfifo failed: ${String(made.stderr)}`);
  const open = new Set<number>();
  return {
    path,
    async engaged() {
      const deadline = Date.now() + ENGAGE_LIMIT_MS;
      for (;;) {
        try {
          const fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
          open.add(fd);
          return {
            release() {
              if (!open.delete(fd)) return;
              try {
                writeSync(fd, 'x');
              } catch (error) {
                if ((error as { code?: unknown }).code !== 'EPIPE') throw error;
              }
              closeSync(fd);
            },
            readerGone: () => fifoReaderGone(path),
          };
        } catch (error) {
          if ((error as { code?: unknown }).code !== 'ENXIO') throw error;
        }
        if (Date.now() > deadline) throw new Error('no read of the held path started');
        await delay(10);
      }
    },
    answerEveryRead() {
      try {
        open.add(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'ENXIO') throw error;
      }
      rmSync(path);
      writeFileSync(path, 'x');
      for (const fd of open) {
        try {
          writeSync(fd, 'x');
        } catch (error) {
          if ((error as { code?: unknown }).code !== 'EPIPE') throw error;
        }
        closeSync(fd);
      }
      open.clear();
    },
    async close() {
      for (const fd of open) closeSync(fd);
      open.clear();
    },
  };
}

async function pipeRead(): Promise<HeldRead> {
  const path = `\\\\.\\pipe\\ok-held-${randomUUID()}`;
  const waiting: Socket[] = [];
  const takers: ((socket: Socket) => void)[] = [];
  const all = new Set<Socket>();
  const engagedSockets = new Set<Socket>();
  let answering = false;
  const server = createServer((socket) => {
    all.add(socket);
    socket.on('error', () => undefined);
    if (answering) {
      socket.end('x');
      return;
    }
    const taker = takers.shift();
    if (taker) taker(socket);
    else waiting.push(socket);
  });
  await new Promise<void>((done) => server.listen(path, done));
  return {
    path,
    async engaged() {
      const socket =
        waiting.shift() ??
        (await Promise.race([
          new Promise<Socket>((done) => takers.push(done)),
          delay(ENGAGE_LIMIT_MS, undefined, { ref: false }).then(() => {
            throw new Error('no read of the held path started');
          }),
        ]));
      const closed = new Promise<void>((done) => {
        if (socket.closed) done();
        else socket.once('close', () => done());
      });
      engagedSockets.add(socket);
      return {
        release: () => {
          engagedSockets.delete(socket);
          socket.end();
        },
        readerGone: () => closed,
      };
    },
    answerEveryRead() {
      answering = true;
      for (const socket of [...waiting.splice(0), ...engagedSockets]) socket.end('x');
      engagedSockets.clear();
    },
    async close() {
      for (const socket of all) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export function heldRead(dir: string): Promise<HeldRead> {
  return process.platform === 'win32' ? pipeRead() : fifoRead(dir);
}
