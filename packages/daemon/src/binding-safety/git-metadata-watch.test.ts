import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { GitMetadataWatch } from './git-metadata-watch.ts';

const WAIT = { timeout: 10_000, interval: 20 };

describe('GitMetadataWatch', () => {
  let base: string;
  let root: string;
  let signals: string[];
  let watch: GitMetadataWatch;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-git-watch-')));
    root = join(base, 'root');
    mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    signals = [];
    watch = new GitMetadataWatch({
      pollMs: 50,
      onSignal: (cause) => signals.push(cause),
      onFailure: () => undefined,
    });
  });

  afterEach(() => {
    watch.close();
    rmSync(base, { recursive: true, force: true });
  });

  test('a write to an unwatched sibling does not signal, and a write to the watched file does', async () => {
    const barrier: string[] = [];
    const sibling = new GitMetadataWatch({
      pollMs: 50,
      onSignal: (cause) => barrier.push(cause),
      onFailure: () => undefined,
    });
    const description = join(root, '.git', 'description');
    try {
      sibling.update(root, [{ path: description, role: 'config' }], [root]);
      expect(
        watch.update(root, [{ path: join(root, '.git', 'HEAD'), role: 'head' }], [root]),
      ).toBeNull();
      await vi.waitFor(() => {
        writeFileSync(description, `live ${Date.now()}\n`);
        expect(barrier).toContain('metadata');
      }, WAIT);
      signals.length = 0;
      barrier.length = 0;

      writeFileSync(description, 'unwatched by the head watch\n');
      await vi.waitFor(() => expect(barrier).toContain('metadata'), WAIT);
      expect(signals).toEqual([]);

      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/other\n');
      await vi.waitFor(() => expect(signals).toContain('metadata'), WAIT);
    } finally {
      sibling.close();
    }
  });

  test('a ref whose folder does not exist yet is watched through its nearest existing parent', async () => {
    const heads = join(root, '.git', 'refs', 'heads');
    watch.update(
      root,
      [
        { path: join(heads, 'team', 'topic'), role: 'branch-ref' },
        { path: join(heads, 'main'), role: 'branch-ref' },
      ],
      [root],
    );
    expect(watch.watchedDirectoryCount).toBe(1);
    await vi.waitFor(() => {
      writeFileSync(join(heads, 'main'), `${Date.now()}\n`);
      expect(signals).toContain('metadata');
    }, WAIT);
    signals.length = 0;

    mkdirSync(join(heads, 'team'));
    await vi.waitFor(() => expect(signals).toContain('metadata'), WAIT);
  });

  test('a .git entry above the folder is polled instead of watching the ancestor directory', async () => {
    watch.update(
      root,
      [
        { path: join(base, '.git'), role: 'git-entry' },
        { path: join(root, '.git'), role: 'git-entry' },
      ],
      [],
    );
    expect(watch.polledPathCount).toBe(1);
    expect(watch.watchedDirectoryCount).toBe(1);
    mkdirSync(join(base, '.git'));
    await vi.waitFor(() => expect(signals).toContain('polled'), WAIT);
  });

  test('a file named for polling is stat-polled as well as watched, so a missed event is still noticed', async () => {
    const head = join(root, '.git', 'HEAD');
    watch.update(root, [{ path: head, role: 'head' }], [root], [head]);
    expect(watch.polledPathCount).toBe(1);
    expect(watch.watchedDirectoryCount).toBe(1);
    writeFileSync(head, 'ref: refs/heads/other\n');
    await vi.waitFor(() => expect(signals).toContain('polled'), WAIT);
  });

  test('more directories than the bound is a watch failure rather than partial watching', () => {
    const limited = new GitMetadataWatch({
      pollMs: 50,
      maxDirectories: 1,
      onSignal: () => undefined,
      onFailure: () => undefined,
    });
    try {
      const failure = limited.update(
        root,
        [
          { path: join(root, '.git', 'HEAD'), role: 'head' },
          { path: join(root, '.git', 'refs', 'heads', 'main'), role: 'branch-ref' },
        ],
        [root],
      );
      expect(failure).toMatchObject({ cause: 'watch-limit' });
      expect(limited.failure).toMatchObject({ cause: 'watch-limit' });
      expect(limited.watchedDirectoryCount).toBe(1);
      expect(
        limited.update(root, [{ path: join(root, '.git', 'HEAD'), role: 'head' }], [root]),
      ).toBeNull();
      expect(limited.failure).toBeNull();
    } finally {
      limited.close();
    }
  });
});
