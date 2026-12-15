import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { holdFirstOpenCheck } from '../../../node-sqlite-host/src/first-open-window.test-helper.ts';
import { runStartCommand } from './start.ts';

test('a folder moved away while the first open checks its import ends the command with the folder-gone status and no other exit', async () => {
  const base = await realpath(await mkdtemp(resolve(tmpdir(), 'ok-start-folder-gone-')));
  const folder = resolve(base, 'notes');
  mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
  writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
  writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
  const originalHome = process.env.HOME;
  process.env.HOME = base;
  const exits: number[] = [];
  const signalNames = ['SIGINT', 'SIGTERM'] as const;
  const listenersBefore = new Map(signalNames.map((signal) => [signal, process.listeners(signal)]));
  const folderGoneExit = Promise.withResolvers<void>();
  const spies = [
    vi.spyOn(process, 'cwd').mockReturnValue(folder),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      if (code === 66) folderGoneExit.resolve();
      return undefined as never;
    }) as never),
  ];
  onTestFinished(async () => {
    for (const signal of signalNames) {
      const before = listenersBefore.get(signal) ?? [];
      for (const listener of process.listeners(signal))
        if (!before.includes(listener)) process.off(signal, listener);
    }
    for (const spy of spies) spy.mockRestore();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(base, { recursive: true, force: true });
  });
  const check = holdFirstOpenCheck();

  await runStartCommand({
    only: 'server',
    openBrowser: false,
    idleShutdown: 'off',
  });
  await check.checking;
  renameSync(folder, `${folder}-moved`);
  check.release();
  await folderGoneExit.promise;

  expect(exits).toEqual([66]);
});
