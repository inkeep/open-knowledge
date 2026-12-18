import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type ConfigFileWatcherUnsubscribe,
  startConfigFileWatcher,
  startMultiPathConfigFileWatcher,
} from './config-file-watcher.ts';

const unreadable = vi.hoisted(() => ({ paths: new Set<string>(), deviceReads: 0 }));
const warnedPaths = vi.hoisted(() => [] as unknown[]);

vi.mock('./logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./logger.ts')>();
  return {
    ...actual,
    getLogger: (name: string) => {
      const real = actual.getLogger(name);
      return Object.assign(Object.create(real) as typeof real, {
        warn: (data: Record<string, unknown>, message?: string) => {
          warnedPaths.push(data.path);
          real.warn(data, message);
        },
      });
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const openSync: typeof fs.openSync = (path, flags, mode) => {
    if (unreadable.paths.has(String(path)))
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return fs.openSync(path, flags, mode);
  };
  const readFileSync = (...[path, options]: Parameters<typeof fs.readFileSync>) => {
    const target =
      typeof path === 'number' ? fs.fstatSync(path) : fs.statSync(path, { throwIfNoEntry: false });
    if (target?.isCharacterDevice()) {
      unreadable.deviceReads++;
      return '';
    }
    return fs.readFileSync(path, options);
  };
  return { ...fs, openSync, readFileSync };
});

interface Fixture {
  root: string;
  absPath: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'ok-config-watcher-'));
  const absPath = join(root, '.openknowledge', 'config.yml');
  mkdirSync(dirname(absPath), { recursive: true });
  return {
    root,
    absPath,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await wait(25);
  }
  return predicate();
}

let fx: Fixture;
const cleanups: ConfigFileWatcherUnsubscribe[] = [];

beforeEach(() => {
  fx = makeFixture();
});

afterEach(async () => {
  unreadable.paths.clear();
  unreadable.deviceReads = 0;
  warnedPaths.length = 0;
  for (const cleanup of cleanups.splice(0)) {
    try {
      await cleanup();
    } catch {}
  }
  fx.cleanup();
});

describe('startConfigFileWatcher', () => {
  test('fires onChange when a new file appears at the watched path', async () => {
    const events: string[] = [];
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      (content) => {
        events.push(content);
      },
      () => {},
    );
    cleanups.push(cleanup);

    expect(existsSync(fx.absPath)).toBe(false);
    writeFileSync(fx.absPath, 'theme: dark\n', 'utf-8');

    const fired = await waitFor(() => events.length > 0, 20_000);
    expect(fired).toBe(true);
    expect(events[0]).toBe('theme: dark\n');
  }, 25_000);

  test('fires onChange when an existing file is modified', async () => {
    writeFileSync(fx.absPath, 'theme: light\n', 'utf-8');

    const events: string[] = [];
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      (content) => {
        events.push(content);
      },
      () => {},
    );
    cleanups.push(cleanup);

    writeFileSync(fx.absPath, 'theme: dark\n', 'utf-8');

    const fired = await waitFor(() => events.length > 0);
    expect(fired).toBe(true);
    expect(events.at(-1)).toBe('theme: dark\n');
  });

  test('does NOT fire onChange for the content present when the watcher starts', async () => {
    writeFileSync(fx.absPath, 'theme: light\n', 'utf-8');

    const events: string[] = [];
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      (content) => {
        events.push(content);
      },
      () => {},
    );
    cleanups.push(cleanup);

    await wait(750);
    expect(events).toEqual([]);
  });

  test('atomic tmp+rename reports the renamed-in content, in at most two change events', async () => {
    writeFileSync(fx.absPath, 'theme: light\n', 'utf-8');

    const events: string[] = [];
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      (content) => {
        events.push(content);
      },
      () => {},
    );
    cleanups.push(cleanup);

    const tmpPath = `${fx.absPath}.tmp.test`;
    writeFileSync(tmpPath, 'theme: dark\n', 'utf-8');
    await rename(tmpPath, fx.absPath);

    const fired = await waitFor(() => events.length > 0);
    expect(fired).toBe(true);
    expect(events.at(-1)).toBe('theme: dark\n');

    await wait(200);
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThanOrEqual(2);
  });

  test('fires onDelete, and not onChange, when the file is unlinked', async () => {
    writeFileSync(fx.absPath, 'theme: light\n', 'utf-8');

    const events: string[] = [];
    let deleted = 0;
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      (content) => {
        events.push(content);
      },
      () => {
        deleted += 1;
      },
    );
    cleanups.push(cleanup);

    unlinkSync(fx.absPath);
    expect(await waitFor(() => deleted > 0)).toBe(true);
    expect(deleted).toBe(1);
    expect(events).toEqual([]);
  });

  test('cleanup function returned is idempotent', async () => {
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      () => {},
      () => {},
    );
    await expect(cleanup()).resolves.toBeUndefined();
    await expect(cleanup()).resolves.toBeUndefined();
  });

  test('handler exceptions are caught and do not crash the watcher', async () => {
    let firstFired = false;
    let secondFired = false;
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      (content) => {
        if (!firstFired) {
          firstFired = true;
          throw new Error('boom');
        }
        if (content === 'theme: dark\n') secondFired = true;
      },
      () => {},
    );
    cleanups.push(cleanup);

    writeFileSync(fx.absPath, 'first\n', 'utf-8');
    await waitFor(() => firstFired);

    writeFileSync(fx.absPath, 'theme: dark\n', 'utf-8');
    const fired = await waitFor(() => secondFired);
    expect(fired).toBe(true);
  });

  test('a decision recorder hears each change the watcher dispatches', async () => {
    const decisions: Array<[string, string, string]> = [];
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      () => {},
      () => {},
      (decision, kind, path) => decisions.push([decision, kind, path]),
    );
    cleanups.push(cleanup);

    writeFileSync(fx.absPath, 'theme: dark\n', 'utf-8');
    expect(await waitFor(() => decisions.length === 1, 20_000)).toBe(true);
    writeFileSync(fx.absPath, 'theme: light\n', 'utf-8');
    expect(await waitFor(() => decisions.length === 2, 20_000)).toBe(true);

    expect(decisions).toEqual([
      ['dispatched', 'config-create', fx.absPath],
      ['dispatched', 'config-update', fx.absPath],
    ]);
  }, 45_000);

  test('a change the watcher cannot read is recorded as a read failure', async () => {
    const decisions: Array<[string, string, string]> = [];
    const cleanup = await startConfigFileWatcher(
      fx.absPath,
      () => {},
      () => {},
      (decision, kind, path) => decisions.push([decision, kind, path]),
    );
    cleanups.push(cleanup);

    unreadable.paths.add(fx.absPath);
    writeFileSync(fx.absPath, 'theme: dark\n', 'utf-8');
    expect(await waitFor(() => decisions.length > 0, 20_000)).toBe(true);

    expect(decisions[0]).toEqual(['drop-read-failed', 'config-create', fx.absPath]);
  }, 25_000);
});

describe('startMultiPathConfigFileWatcher', () => {
  function makeMultiFixture(): { root: string; pathA: string; pathB: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), 'ok-multi-config-watcher-'));
    const pathA = join(root, 'patterns.txt');
    const pathB = join(root, '.gitignore');
    return {
      root,
      pathA,
      pathB,
      cleanup: () => {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {}
      },
    };
  }

  let multiFx: { root: string; pathA: string; pathB: string; cleanup: () => void };

  beforeEach(() => {
    multiFx = makeMultiFixture();
  });

  afterEach(() => {
    multiFx.cleanup();
  });

  test('rejects empty paths array', async () => {
    let threw = false;
    try {
      await startMultiPathConfigFileWatcher([], () => {});
    } catch (err) {
      threw = true;
      expect((err as Error).message).toContain('at least one');
    }
    expect(threw).toBe(true);
  });

  test.runIf(process.platform !== 'win32')(
    'warns about a device and follows a replacement link to a regular ignore file',
    async () => {
      const { pathA, pathB } = multiFx;
      writeFileSync(pathA, 'drafts/\n');
      symlinkSync('/dev/zero', pathB);
      expect(statSync(pathB).isCharacterDevice()).toBe(true);
      const changed = Promise.withResolvers<[string, string]>();
      const watcher = await startMultiPathConfigFileWatcher([pathA, pathB], (path, content) => {
        changed.resolve([path, content]);
      });
      cleanups.push(watcher);
      expect(warnedPaths).toEqual([pathB]);
      const warnedAtStart = warnedPaths.length;
      watcher.resync();
      expect(unreadable.deviceReads).toBe(0);
      expect(warnedPaths.slice(warnedAtStart)).toEqual([pathB]);

      unlinkSync(pathB);
      symlinkSync(pathA, pathB);
      expect(await changed.promise).toEqual([pathB, 'drafts/\n']);
    },
  );

  test.runIf(process.platform !== 'win32')(
    'warns when a watched ignore file is replaced by a device while the watcher runs',
    async () => {
      const { pathA, pathB } = multiFx;
      writeFileSync(pathA, 'drafts/\n');
      writeFileSync(pathB, 'build/\n');
      const readFailed = Promise.withResolvers<string>();
      const watcher = await startMultiPathConfigFileWatcher(
        [pathA, pathB],
        () => {},
        (decision, _kind, path) => {
          if (decision === 'drop-read-failed') readFailed.resolve(path);
        },
      );
      cleanups.push(watcher);
      expect(warnedPaths).toEqual([]);

      unlinkSync(pathA);
      symlinkSync('/dev/zero', pathA);
      expect(await readFailed.promise).toBe(pathA);
      expect(warnedPaths).toEqual([pathA]);
      expect(unreadable.deviceReads).toBe(0);
    },
  );

  test('fires onChange with the path that changed when one of multiple watched files appears', async () => {
    const events: Array<{ path: string; content: string }> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        events.push({ path, content });
      },
    );
    cleanups.push(cleanup);

    writeFileSync(multiFx.pathA, 'drafts/\n', 'utf-8');

    const fired = await waitFor(() => events.length > 0, 20_000);
    expect(fired).toBe(true);
    const matched = events.find((e) => e.path === multiFx.pathA);
    expect(matched).toBeDefined();
    expect(matched?.content).toBe('drafts/\n');
    expect(events.some((e) => e.path === multiFx.pathB)).toBe(false);
  }, 25_000);

  test('a decision recorder hears each change and read failure on a watched path', async () => {
    writeFileSync(multiFx.pathA, 'drafts/\n', 'utf-8');
    const decisions: Array<[string, string, string]> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      () => {},
      (decision, kind, path) => decisions.push([decision, kind, path]),
    );
    cleanups.push(cleanup);

    writeFileSync(multiFx.pathA, 'drafts/\nscratch/\n', 'utf-8');
    expect(await waitFor(() => decisions.length === 1, 20_000)).toBe(true);
    unreadable.paths.add(multiFx.pathB);
    writeFileSync(multiFx.pathB, 'node_modules/\n', 'utf-8');
    expect(await waitFor(() => decisions.length === 2, 20_000)).toBe(true);

    expect(decisions).toEqual([
      ['dispatched', 'config-update', multiFx.pathA],
      ['drop-read-failed', 'config-create', multiFx.pathB],
    ]);
  }, 45_000);

  test('dispatches independent callbacks per path when both files change', async () => {
    writeFileSync(multiFx.pathA, '*.tmp\n', 'utf-8');
    writeFileSync(multiFx.pathB, 'node_modules/\n', 'utf-8');

    const events: Array<{ path: string; content: string }> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        events.push({ path, content });
      },
    );
    cleanups.push(cleanup);

    writeFileSync(multiFx.pathA, '*.tmp\n*.log\n', 'utf-8');
    writeFileSync(multiFx.pathB, 'node_modules/\ndist/\n', 'utf-8');

    const fired = await waitFor(
      () =>
        events.some((e) => e.path === multiFx.pathA && e.content.includes('*.log')) &&
        events.some((e) => e.path === multiFx.pathB && e.content.includes('dist/')),
    );
    expect(fired).toBe(true);
  });

  test('does NOT fire for the content present on either path when the watcher starts', async () => {
    writeFileSync(multiFx.pathA, 'drafts/\n', 'utf-8');
    writeFileSync(multiFx.pathB, 'node_modules/\n', 'utf-8');

    const events: Array<{ path: string; content: string }> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        events.push({ path, content });
      },
    );
    cleanups.push(cleanup);

    await wait(750);
    expect(events).toEqual([]);
  });

  test('atomic tmp+rename on one path produces a single change event for that path only', async () => {
    writeFileSync(multiFx.pathA, '*.tmp\n', 'utf-8');
    writeFileSync(multiFx.pathB, 'node_modules/\n', 'utf-8');

    const events: Array<{ path: string; content: string }> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        events.push({ path, content });
      },
    );
    cleanups.push(cleanup);

    const tmpPath = `${multiFx.pathA}.tmp.test`;
    writeFileSync(tmpPath, '*.tmp\n*.log\n', 'utf-8');
    await rename(tmpPath, multiFx.pathA);

    const fired = await waitFor(() => events.length > 0);
    expect(fired).toBe(true);
    const matchedA = events.filter((e) => e.path === multiFx.pathA);
    expect(matchedA.length).toBeGreaterThan(0);
    expect(matchedA.at(-1)?.content).toBe('*.tmp\n*.log\n');
    expect(events.some((e) => e.path === multiFx.pathB)).toBe(false);

    await wait(200);
    expect(matchedA.length).toBeLessThanOrEqual(2);
  });

  test('handler exception on one path does not break event delivery for the other', async () => {
    let threwOnceForA = false;
    const seenOnB: string[] = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        if (path === multiFx.pathA && !threwOnceForA) {
          threwOnceForA = true;
          throw new Error('boom on A');
        }
        if (path === multiFx.pathB) seenOnB.push(content);
      },
    );
    cleanups.push(cleanup);

    writeFileSync(multiFx.pathA, 'first\n', 'utf-8');
    await waitFor(() => threwOnceForA);

    writeFileSync(multiFx.pathB, 'expected\n', 'utf-8');
    const fired = await waitFor(() => seenOnB.includes('expected\n'));
    expect(fired).toBe(true);
  });

  test('cleanup function is idempotent', async () => {
    const cleanup = await startMultiPathConfigFileWatcher([multiFx.pathA, multiFx.pathB], () => {});
    await expect(cleanup()).resolves.toBeUndefined();
    await expect(cleanup()).resolves.toBeUndefined();
  });

  test('does not fire onChange for sibling files in the same dir that are not in the watched set', async () => {
    const events: Array<{ path: string; content: string }> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        events.push({ path, content });
      },
    );
    cleanups.push(cleanup);

    const siblingPath = join(multiFx.root, 'unrelated.txt');
    writeFileSync(siblingPath, 'hello\n', 'utf-8');
    await wait(750);
    expect(events).toEqual([]);
  });

  test('does not fire onChange when a watched file is unlinked', async () => {
    writeFileSync(multiFx.pathA, '*.tmp\n', 'utf-8');

    const events: Array<{ path: string; content: string }> = [];
    const cleanup = await startMultiPathConfigFileWatcher(
      [multiFx.pathA, multiFx.pathB],
      (path, content) => {
        events.push({ path, content });
      },
    );
    cleanups.push(cleanup);

    unlinkSync(multiFx.pathA);
    await wait(250);
    expect(events).toEqual([]);
  });
});
