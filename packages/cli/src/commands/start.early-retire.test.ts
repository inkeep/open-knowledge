import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  RETIRE_SECRET_FILE,
  releaseServerLock,
  resolveLockDir,
  shutdownReceiptPath,
} from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as lastPortModule from './last-port.ts';
import { runStartCommand } from './start.ts';

test('a retire request that arrives before start finishes boot still shuts the server down cleanly', async () => {
  const base = await realpath(await mkdtemp(resolve(tmpdir(), 'ok-start-early-retire-')));
  const folder = resolve(base, 'notes');
  mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
  writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
  writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
  const originalHome = process.env.HOME;
  process.env.HOME = base;
  const lockDir = resolveLockDir(folder);
  const exits: number[] = [];
  const exited = Promise.withResolvers<void>();
  const serving = Promise.withResolvers<number>();
  const resumeLastPort = Promise.withResolvers<void>();
  const originalServeOnLastPort = lastPortModule.serveOnLastPort;
  const spies = [
    vi.spyOn(process, 'cwd').mockReturnValue(folder),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      exited.resolve();
      return undefined as never;
    }) as never),
    vi.spyOn(lastPortModule, 'serveOnLastPort').mockImplementation(async (options) => {
      const served = await originalServeOnLastPort(options);
      serving.resolve(served.port);
      await resumeLastPort.promise;
      return served;
    }),
  ];
  let started: Promise<void> | undefined;
  let servedPort: number | undefined;
  onTestFinished(async () => {
    resumeLastPort.resolve();
    if (
      exits.length === 0 &&
      servedPort !== undefined &&
      existsSync(join(lockDir, RETIRE_SECRET_FILE))
    ) {
      const secret = readFileSync(join(lockDir, RETIRE_SECRET_FILE), 'utf-8').trim();
      await fetch(`http://127.0.0.1:${servedPort}/v1/local/server/retire`, {
        method: 'POST',
        headers: { 'openknowledge-retire-secret': secret },
      }).catch(() => undefined);
    }
    await started?.catch(() => undefined);
    let stopped = servedPort === undefined || exits.length > 0;
    if (!stopped) {
      const outcome = await Promise.race([
        exited.promise.then(() => 'exited' as const),
        new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 15_000)),
      ]);
      stopped = outcome === 'exited' || exits.length > 0;
    }
    try {
      if (!stopped) {
        throw new Error('In-process server did not stop before teardown');
      }
    } finally {
      releaseServerLock(lockDir);
      for (const spy of spies) spy.mockRestore();
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(base, { recursive: true, force: true });
    }
  });

  started = runStartCommand({
    only: 'server',
    openBrowser: false,
    idleShutdown: 'off',
  });
  const port = await serving.promise;
  servedPort = port;
  const secret = readFileSync(join(lockDir, RETIRE_SECRET_FILE), 'utf-8').trim();
  const response = await fetch(`http://127.0.0.1:${port}/v1/local/server/retire`, {
    method: 'POST',
    headers: { 'openknowledge-retire-secret': secret },
  });
  expect(response.status).toBe(200);

  resumeLastPort.resolve();
  await started;
  await exited.promise;

  expect(exits).toEqual([0]);
  expect(existsSync(shutdownReceiptPath(lockDir))).toBe(true);
  expect(existsSync(join(lockDir, RETIRE_SECRET_FILE))).toBe(false);
}, 60_000);

test('a SIGINT during a failing boot exits with cancellation status before reuse recovery', async () => {
  const base = await realpath(await mkdtemp(resolve(tmpdir(), 'ok-start-early-sigint-')));
  const folder = resolve(base, 'notes');
  mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
  writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
  writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
  const originalHome = process.env.HOME;
  process.env.HOME = base;
  const lockDir = resolveLockDir(folder);
  const exits: number[] = [];
  const inBoot = Promise.withResolvers<void>();
  const failBoot = Promise.withResolvers<void>();
  const spies = [
    vi.spyOn(process, 'cwd').mockReturnValue(folder),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      return undefined as never;
    }) as never),
    vi.spyOn(lastPortModule, 'serveOnLastPort').mockImplementation(async () => {
      inBoot.resolve();
      await failBoot.promise;
      throw new Error('simulated boot failure');
    }),
  ];
  let started: Promise<void> | undefined;
  onTestFinished(async () => {
    failBoot.resolve();
    await started?.catch(() => undefined);
    releaseServerLock(lockDir);
    for (const spy of spies) spy.mockRestore();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(base, { recursive: true, force: true });
  });

  started = runStartCommand({
    only: 'server',
    openBrowser: false,
    idleShutdown: 'off',
  });
  await inBoot.promise;
  process.emit('SIGINT', 'SIGINT');
  failBoot.resolve();
  await started;

  expect(exits).toEqual([130]);
}, 30_000);
