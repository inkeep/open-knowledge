import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { GitMetadataWatch } from './git-metadata-watch.ts';

test.each(['create', 'remove'] as const)(
  'a polled path signals a %s immediately after registration from its registration snapshot',
  async (change) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-poll-baseline-')));
    const root = join(base, 'root');
    const target = join(base, '.git');
    mkdirSync(root);
    if (change === 'remove') mkdirSync(target);
    const signal = vi.fn();
    const watcher = new GitMetadataWatch({ pollMs: 20, onSignal: signal, onFailure: vi.fn() });
    try {
      watcher.update(root, [{ path: target, role: 'git-entry' }], []);
      expect(watcher.polledPathCount).toBe(1);
      expect(watcher.watchedDirectoryCount).toBe(0);
      if (change === 'create') mkdirSync(target);
      else rmSync(target, { recursive: true });
      await vi.waitFor(() => expect(signal).toHaveBeenCalledExactlyOnceWith('polled'), {
        timeout: 10_000,
        interval: 20,
      });
      if (change === 'create') rmSync(target, { recursive: true });
      else mkdirSync(target);
      await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(2), {
        timeout: 10_000,
        interval: 20,
      });
    } finally {
      watcher.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
);
