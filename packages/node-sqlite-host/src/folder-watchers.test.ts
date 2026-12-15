import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { watchFolderIgnoreRules } from './folder-watchers.ts';

test('a failed ignore-rule rebuild broadcasts nothing, and the next successful one signals files', async ({
  onTestFinished,
}) => {
  const folder = await mkdtemp(join(tmpdir(), 'ok-ignore-rules-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const outcomes = [
    { ok: false as const, error: new Error('unreadable .gitignore') },
    { ok: true as const, patternCount: 1, nestedFileCount: 0, bytes: 3, durationMs: 0 },
  ];
  let rebuilds = 0;
  const broadcasts: unknown[][] = [];
  const watcher = await watchFolderIgnoreRules({
    brainDir: folder,
    filter: {
      rebuildIgnorePatterns: async () => {
        const outcome = outcomes[rebuilds] ?? outcomes[1];
        rebuilds += 1;
        return outcome;
      },
    },
    reconcile: async () => undefined,
    broadcaster: {
      signal: (...args: unknown[]) => {
        broadcasts.push(['signal', ...args]);
      },
    },
  });

  onTestFinished(() => watcher.close());

  await writeFile(join(folder, '.gitignore'), 'a/\n');
  await expect.poll(() => rebuilds, { timeout: 10_000, interval: 50 }).toBe(1);
  await writeFile(join(folder, '.gitignore'), 'b/\n');
  await expect.poll(() => broadcasts.length, { timeout: 10_000, interval: 50 }).toBe(1);

  expect(rebuilds).toBe(2);
  expect(broadcasts).toEqual([['signal', 'files']]);
});
