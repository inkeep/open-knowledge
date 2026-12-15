import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENKNOWLEDGE_DIR, SINGLE_FILE_PARENT_STOP } from '@inkeep/openknowledge-core';
import {
  acquireServerLock,
  EPHEMERAL_BRAIN_DIR_PREFIX,
  markServerLockDraining,
  readServerLock,
  releaseServerLock,
  resolveLockDir,
} from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { formatShutdownNotice } from '../../src/commands/start.ts';

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function verifyParentStop(stopDuringBoot: boolean): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-parent-stop-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const notes = join(root, 'notes');
  mkdirSync(home);
  mkdirSync(notes);
  const file = join(notes, 'page.md');
  writeFileSync(file, '# Synthetic page\n');
  const brainDir = mkdtempSync(join(tmpdir(), EPHEMERAL_BRAIN_DIR_PREFIX));
  cleanups.push(() => rm(brainDir, { recursive: true, force: true }));

  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const lockDir = resolveLockDir(brainDir);
  if (stopDuringBoot) {
    acquireServerLock(lockDir, { port: 0, worktreeRoot: brainDir, kind: 'interactive' });
    cleanups.push(() => releaseServerLock(lockDir));
    markServerLockDraining(lockDir);
  }

  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--conditions=development',
      fileURLToPath(new URL('../../src/cli.ts', import.meta.url)),
      'start',
      '--single-file',
      file,
      '--brain-dir',
      brainDir,
      '--owns-brain-dir',
      '--only',
      'server',
      '--port',
      '0',
      '--idle-shutdown',
      'off',
    ],
    {
      cwd: root,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let stdout = '';
  let stderr = '';
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  const reader = child.stdout;
  if (reader === null) throw new Error('The single-file child must have a stdout pipe');
  reader.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const diagnostics = () =>
    `exitCode=${child.exitCode} signal=${child.signalCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`;

  await expect
    .poll(
      () => {
        if (exited()) return true;
        if (stopDuringBoot) return existsSync(join(brainDir, OPENKNOWLEDGE_DIR, 'config.yml'));
        const lock = readServerLock(lockDir);
        return !!lock?.url && stdout.includes(lock.url);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  if (exited()) await closed;
  expect(exited(), diagnostics()).toBe(false);
  if (stopDuringBoot) {
    expect(readServerLock(lockDir)).toMatchObject({ pid: process.pid, draining: true });
  } else {
    const readerClosed = once(reader, 'close');
    reader.destroy();
    await readerClosed;
  }

  await new Promise<void>((resolveSend, rejectSend) => {
    child.send(SINGLE_FILE_PARENT_STOP, (error) => {
      if (error === null) resolveSend();
      else rejectSend(error);
    });
  });
  if (stopDuringBoot) releaseServerLock(lockDir);

  const [code, signal] = await closed;
  expect({ code, signal }, diagnostics()).toEqual({ code: 0, signal: null });
  if (stopDuringBoot) expect(stdout).not.toContain(formatShutdownNotice('SIGTERM')[0]);
  else expect(existsSync(brainDir), diagnostics()).toBe(false);
}

test(
  'a parent stop that arrives while the single-file server is still booting ends it before it serves',
  () => verifyParentStop(true),
  120_000,
);

test(
  'a parent stop after the single-file stdout reader closes removes the owned brain',
  () => verifyParentStop(false),
  120_000,
);
