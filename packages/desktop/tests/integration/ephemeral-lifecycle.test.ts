import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SINGLE_FILE_PARENT_STOP } from '@inkeep/openknowledge-core';
import { createEphemeralBrainDir, isProcessAlive } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { resolveDetachedSpawnArgs } from '../../src/main/resolve-detached-spawn-args.ts';
import { configureBrainGitRepositories } from '../support/git-fixture.test-helper.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_MJS_PATH = resolve(HERE, '../../../cli/dist/cli.mjs');
const SHELL_DIST_PATH = resolve(HERE, '../../../cli/dist/public');

const LOCK_POLL_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 50;

interface ServerLockMetadata {
  pid: number;
  port: number;
  worktreeRoot: string;
}

function readLock(lockDir: string): ServerLockMetadata | null {
  const lockPath = join(lockDir, 'server.lock');
  if (!existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf-8')) as ServerLockMetadata;
    return typeof parsed.port === 'number' && parsed.port > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function waitForLock(lockDir: string): Promise<ServerLockMetadata> {
  const deadline = Date.now() + LOCK_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const lock = readLock(lockDir);
    if (lock) return lock;
    await wait(POLL_INTERVAL_MS);
  }
  throw new Error(`server.lock with a bound port did not appear at ${lockDir}`);
}

describe('ephemeral single-file lifecycle (real CLI)', () => {
  let userDir: string;
  let notesDir: string;
  let filePath: string;
  let tempBrainDir: string;
  let server: ChildProcess | null = null;

  beforeEach(async () => {
    userDir = await mkdtemp(resolve(tmpdir(), 'ok-ephemeral-it-'));
    notesDir = join(userDir, 'notes');
    mkdirSync(notesDir, { recursive: true });
    filePath = join(notesDir, 'todo.md');
    writeFileSync(filePath, '# Todo\n\n- one\n- two\n', 'utf-8');
    writeFileSync(join(notesDir, 'other.md'), '# Other\n', 'utf-8');
    writeFileSync(join(notesDir, 'pic.png'), 'not-a-real-png', 'utf-8');
    tempBrainDir = createEphemeralBrainDir(notesDir);
  });

  afterEach(async () => {
    if (server !== null && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGKILL');
      await once(server, 'exit');
    }
    server = null;
    await rm(userDir, { recursive: true, force: true });
    await rm(tempBrainDir, { recursive: true, force: true });
  });

  test('boots with no user-dir artifacts (G4), reports singleFile, and tears down cleanly (G7)', async () => {
    if (!existsSync(CLI_MJS_PATH)) {
      throw new Error(`CLI dist not built at ${CLI_MJS_PATH}. Run 'bun run build' first.`);
    }

    const child = spawn(
      process.execPath,
      [
        CLI_MJS_PATH,
        'start',
        '--single-file',
        filePath,
        '--brain-dir',
        tempBrainDir,
        '--port',
        '0',
        '--react-shell-dist-dir',
        SHELL_DIST_PATH,
        '--no-color',
      ],
      {
        env: {
          ...process.env,
          HOME: join(userDir, 'home'),
          USERPROFILE: join(userDir, 'home'),
          OK_LOCK_KIND: 'interactive',
          NODE_ENV: 'test',
        },
        detached: true,
        stdio: process.platform === 'win32' ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
        cwd: tempBrainDir,
      },
    );
    child.unref();
    child.channel?.unref();
    server = child;
    expect(child.pid).toBeDefined();

    const lockDir = join(tempBrainDir, '.openknowledge', 'local');
    const lock = await waitForLock(lockDir);

    expect(lock.worktreeRoot).toBe(tempBrainDir);
    expect(lock.pid).toBe(child.pid as number);

    expect(readdirSync(notesDir).sort()).toEqual(['other.md', 'pic.png', 'todo.md']);

    const res = await fetch(`http://127.0.0.1:${lock.port}/v1/brains/local/bootstrap`, {
      headers: { Accept: 'application/json', Host: `127.0.0.1:${lock.port}` },
    });
    expect(res.status).toBe(200);
    const config = (await res.json()) as { singleFile?: boolean };
    expect(config.singleFile).toBe(true);

    await configureBrainGitRepositories(tempBrainDir, `http://127.0.0.1:${lock.port}`);

    if (process.platform === 'win32') {
      await new Promise<void>((resolveStop, rejectStop) => {
        child.send(SINGLE_FILE_PARENT_STOP, (error) => {
          if (error !== null) rejectStop(error);
          else resolveStop();
        });
      });
    } else {
      child.kill('SIGTERM');
    }
    const releaseDeadline = Date.now() + LOCK_POLL_TIMEOUT_MS;
    let released = false;
    let exited = false;
    while (Date.now() < releaseDeadline) {
      const current = readLock(lockDir);
      if (current === null || current.pid !== lock.pid) released = true;
      if (!isProcessAlive(lock.pid)) exited = true;
      if (released && exited) break;
      await wait(POLL_INTERVAL_MS);
    }
    expect(released).toBe(true);
    expect(exited).toBe(true);
    server = null;

    await rm(tempBrainDir, { recursive: true, force: true });
    expect(existsSync(tempBrainDir)).toBe(false);
    expect(readdirSync(notesDir).sort()).toEqual(['other.md', 'pic.png', 'todo.md']);
    expect(readFileSync(filePath, 'utf-8')).toBe('# Todo\n\n- one\n- two\n');
  }, 60_000);

  test('a server started with main’s lone-file arguments ends itself once nothing is connected and removes its session folder', async () => {
    if (!existsSync(CLI_MJS_PATH)) {
      throw new Error(`CLI dist not built at ${CLI_MJS_PATH}. Run 'bun run build' first.`);
    }
    const spawnErrorLog = join(userDir, 'spawn-error.log');
    const spawnErrorLogFd = openSync(spawnErrorLog, 'a');
    const spawnArgs = resolveDetachedSpawnArgs({
      platform: process.platform,
      isPackaged: false,
      parentExecPath: process.execPath,
      bundleCliMjsPath: CLI_MJS_PATH,
      reactShellDistDir: SHELL_DIST_PATH,
      contentDir: notesDir,
      spawnErrorLogFd,
      env: {
        ...process.env,
        HOME: join(userDir, 'home'),
        USERPROFILE: join(userDir, 'home'),
        NODE_ENV: 'test',
      },
      singleFile: filePath,
      projectDir: tempBrainDir,
    });
    const args = [...spawnArgs.args, '--port', '0'];
    const idleFlag = args.indexOf('--idle-shutdown');
    expect(idleFlag).toBeGreaterThan(-1);
    args[idleFlag + 1] = '2s';

    const child = spawn(spawnArgs.file, args, spawnArgs.opts);
    closeSync(spawnErrorLogFd);
    child.unref();
    server = child;
    const exited = once(child, 'exit');

    await waitForLock(join(tempBrainDir, '.openknowledge', 'local'));
    const [code] = await exited;
    server = null;

    expect({ code, stderr: readFileSync(spawnErrorLog, 'utf-8').slice(-2000) }).toMatchObject({
      code: 0,
    });
    expect(existsSync(tempBrainDir)).toBe(false);
    expect(readFileSync(filePath, 'utf-8')).toBe('# Todo\n\n- one\n- two\n');
  }, 60_000);
});
