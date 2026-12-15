import { mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLocalImportProgress } from '@inkeep/openknowledge-core';
import { importProgressPath } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { createImportProgressFile } from './import-progress-file.ts';

let brainDir: string;
beforeEach(async () => {
  brainDir = await mkdtemp(join(tmpdir(), 'ok-import-progress-'));
});
afterEach(async () => {
  await rm(brainDir, { recursive: true, force: true });
});

async function waitForFile(predicate: (raw: string) => boolean): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const raw = await readFile(importProgressPath(brainDir), 'utf8').catch(() => '');
    if (raw && predicate(raw)) return raw;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('progress file never reached the expected state');
}

test('progress lands on disk for other processes to read and disappears when the import ends', async () => {
  const file = createImportProgressFile(brainDir, { pid: 4242 });
  file.report({ phase: 'scanning', done: 0, total: 0 });
  file.report({ phase: 'importing', done: 1, total: 3 });
  const raw = await waitForFile((text) => text.includes('importing'));
  expect(parseLocalImportProgress(raw)).toMatchObject({
    formatVersion: 1,
    pid: 4242,
    phase: 'importing',
    done: 1,
    total: 3,
  });
  file.report({ phase: 'importing', done: 2, total: 3 });
  await waitForFile((text) => text.includes('"done":2'));
  await file.finish();
  await expect(readFile(importProgressPath(brainDir), 'utf8')).rejects.toThrow();
  file.report({ phase: 'verifying', done: 1, total: 3 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await expect(readFile(importProgressPath(brainDir), 'utf8')).rejects.toThrow();
});

test("progress reported after the brain folder moves away makes nothing at the folder's old path", async () => {
  const file = createImportProgressFile(brainDir, { pid: 4242 });
  file.report({ phase: 'importing', done: 1, total: 1 });
  await waitForFile((text) => text.includes('importing'));
  const movedTo = `${brainDir}-moved`;
  await rename(brainDir, movedTo);
  onTestFinished(() => rm(movedTo, { recursive: true, force: true }));

  file.report({ phase: 'verifying', done: 0, total: 1 });
  await file.finish();

  await expect(readdir(brainDir, { recursive: true })).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a quiet phase keeps refreshing its timestamp so readers know the import is alive', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let clock = 1_000;
  const file = createImportProgressFile(brainDir, { pid: 4242, now: () => clock });
  try {
    file.report({ phase: 'activating', done: 0, total: 0 });
    await waitForFile((text) => text.includes('"updatedAt":1000'));
    clock = 9_000;
    vi.advanceTimersByTime(5_000);
    const refreshed = await waitForFile((text) => text.includes('"updatedAt":9000'));
    expect(parseLocalImportProgress(refreshed)).toMatchObject({
      phase: 'activating',
      updatedAt: 9_000,
    });
  } finally {
    await file.finish();
    vi.useRealTimers();
  }
});
