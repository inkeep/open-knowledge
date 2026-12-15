import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { APP_PACKAGE_ROOT } from '../stress/_helpers/seed-key.ts';
import { createViteStartupRequest } from '../stress/_helpers/server-process.ts';
import type { WorkerServerLaunch } from '../stress/_helpers/worker-server-command.ts';
import { workerServerStopAllowance } from '../stress/_helpers/worker-server-lifetime.ts';

const OWNER = join(APP_PACKAGE_ROOT, 'tests', 'stress', '_helpers', 'worker-server-lifetime.cjs');
const FAILING_SEND = join(import.meta.dirname, 'worker-lifetime', 'failing-ipc-send.cjs');
const STOP_CAP_MS = 2_000;

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function unadmittedPrebuiltLaunch(): { launch: WorkerServerLaunch; owned: string[] } {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lifetime-ipc-')));
  scratchDirs.push(scratch);
  const sandboxRoot = join(scratch, 'sandbox');
  const sandbox = {
    root: sandboxRoot,
    contentDir: join(sandboxRoot, 'content'),
    stateRoot: join(sandboxRoot, 'state'),
  };
  const viteCacheDir = join(scratch, 'vite-cache');
  const serverLogPath = join(scratch, 'server.log');
  for (const dir of [sandbox.root, sandbox.contentDir, sandbox.stateRoot, viteCacheDir])
    mkdirSync(dir);
  writeFileSync(serverLogPath, '');
  const request = createViteStartupRequest('127.0.0.1');
  scratchDirs.push(request.receiptDir);
  return {
    launch: {
      request,
      workerServerEnv: {},
      sandbox,
      viteCacheDir,
      serverLog: { path: serverLogPath, fd: 1 },
      serving: { kind: 'prebuilt', outputDir: join(scratch, 'prebuilt') },
      command: null,
      ...workerServerStopAllowance(STOP_CAP_MS),
    },
    owned: [sandbox.root, viteCacheDir, request.receiptDir, serverLogPath],
  };
}

function spawnOwner(launch: unknown, preload: readonly string[] = []) {
  const owner = spawn(
    process.execPath,
    [...preload.flatMap((path) => ['--require', path]), OWNER, JSON.stringify(launch)],
    { cwd: APP_PACKAGE_ROOT, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderr = '';
  owner.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    owner.once('exit', (code, signal) => resolve({ code, signal })),
  );
  return { owner, exited, stderr: () => stderr };
}

describe('a worker server lifetime owner whose caller is gone', () => {
  test('a failed IPC send does not crash the owner, and the disconnect still runs its teardown', async () => {
    const { launch, owned } = unadmittedPrebuiltLaunch();
    const { owner, exited, stderr } = spawnOwner(launch, [FAILING_SEND]);
    const sendFailed = new Promise<void>((resolve) => {
      owner.stderr?.on('data', () => {
        if (stderr().includes('failing ipc send: launch-error')) resolve();
      });
    });

    await sendFailed;
    if (owner.connected) owner.disconnect();

    expect(await exited, stderr()).toEqual({ code: 0, signal: null });
    expect(owned.filter((path) => existsSync(path))).toEqual([]);
  });
});

describe('a worker server lifetime owner given a launch without its stop allowance', () => {
  test('refuses the launch before starting a leader, and the disconnect still runs its teardown', async () => {
    const { launch, owned } = unadmittedPrebuiltLaunch();
    const { owner, exited, stderr } = spawnOwner({ ...launch, stopMs: undefined });
    const messages: unknown[] = [];
    const stopped = new Promise<void>((resolve) => {
      owner.on('message', (message: unknown) => {
        messages.push(message);
        if (typeof message === 'object' && message !== null && 'type' in message) {
          if (message.type === 'stopped') resolve();
        }
      });
    });

    await stopped;
    if (owner.connected) owner.disconnect();

    expect(messages).toEqual([
      {
        type: 'launch-error',
        message: `a worker server launch needs a whole-millisecond SIGTERM grace inside its stop allowance and received reapMs=${launch.reapMs}, stopMs=undefined`,
      },
      { type: 'stopped', error: null },
    ]);
    expect(await exited, stderr()).toEqual({ code: 0, signal: null });
    expect(owned.filter((path) => existsSync(path))).toEqual([]);
  });
});
