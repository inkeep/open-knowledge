import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runningAsRoot } from '../../../test-support/capabilities.test-helper.ts';
import { restrictFilePermissions } from '../../../test-support/file-permissions.test-helper.ts';
import type { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import { openNativeFolderWatcher, type RegisteredFolderWatcher } from './folder-native-watcher.ts';

const NTFS_LISTING_GRANTS_ATTRIBUTES =
  "NTFS lets anyone who can list a folder read its entries' attributes, so permissions cannot make an entry's metadata unreadable while its folder still lists";

const interleaving = vi.hoisted(() => ({
  afterStat: undefined as ((path: unknown) => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const lstat: typeof actual.lstat = new Proxy(actual.lstat, {
    async apply(target, receiver, args) {
      const result = await Reflect.apply(target, receiver, args);
      interleaving.afterStat?.(args[0]);
      return result;
    },
  });
  return { ...actual, lstat };
});

describe('recursive watcher snapshot admission', () => {
  let folder: string;
  let handles: RegisteredFolderWatcher[];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-watcher-snapshot-')));
    handles = [];
  });

  afterEach(async () => {
    interleaving.afterStat = undefined;
    await Promise.all(handles.map((handle) => handle.close()));
    rmSync(folder, { recursive: true, force: true });
  });

  test.each(['removed', 'replaced by a file'] as const)(
    'a child %s between metadata and enumeration does not disable the readable tree',
    async (change) => {
      const child = join(folder, 'racing-child');
      mkdirSync(child);
      writeFileSync(join(folder, 'control.md'), 'readable bytes');
      let raced = false;
      interleaving.afterStat = (path) => {
        if (path !== child || raced) return;
        raced = true;
        rmSync(child, { recursive: true });
        if (change === 'replaced by a file') writeFileSync(child, 'replacement bytes');
      };
      const events: Array<{ kind: string; path: string }> = [];
      const errors: unknown[] = [];
      let recoveries = 0;
      let send: Parameters<typeof subscribeCoreFolderChanges>[0]['onEvent'] | undefined;
      const handle = await openNativeFolderWatcher({
        folder,
        ignored: () => false,
        excludedDirectories: new Map(),
        maxPendingPaths: 16,
        onEvent: (kind, path) => events.push({ kind, path }),
        onRecovery: () => {
          recoveries++;
        },
        onRootGone: () => {},
        onError: (error) => errors.push(error),
        subscribe: async (options) => {
          send = options.onEvent;
          return { close: async () => {} };
        },
      });
      handles.push(handle);
      expect(raced).toBe(true);
      if (send === undefined) throw new Error('the readable tree was not subscribed');
      handle.activate?.();
      send('change', 'control.md');
      expect(events).toEqual([{ kind: 'change', path: join(folder, 'control.md') }]);
      expect(recoveries).toBe(1);
      expect(errors).toEqual([]);
    },
  );

  test.skipIf(runningAsRoot).for(['directory listing', 'entry metadata'] as const)(
    'an unreadable child %s reports its failure without disabling its readable sibling',
    async (operation, { skip }) => {
      const listing = operation === 'directory listing';
      skip(!listing && process.platform === 'win32', NTFS_LISTING_GRANTS_ATTRIBUTES);
      const child = join(folder, 'unreadable');
      mkdirSync(child);
      writeFileSync(join(child, 'private.md'), 'unreadable bytes');
      writeFileSync(join(folder, 'control.md'), 'readable bytes');
      const restore = restrictFilePermissions(child, listing ? 0o000 : 0o400, ['ReadData']);
      try {
        const events: Array<{ kind: string; path: string }> = [];
        const errors: unknown[] = [];
        const entryErrors: unknown[] = [];
        let recoveries = 0;
        let send: Parameters<typeof subscribeCoreFolderChanges>[0]['onEvent'] | undefined;
        const handle = await openNativeFolderWatcher({
          folder,
          ignored: () => false,
          excludedDirectories: new Map(),
          maxPendingPaths: 16,
          onEvent: (kind, path) => events.push({ kind, path }),
          onRecovery: () => {
            recoveries++;
          },
          onRootGone: () => {},
          onError: (error) => errors.push(error),
          onEntryError: (error) => entryErrors.push(error),
          subscribe: async (options) => {
            send = options.onEvent;
            return { close: async () => {} };
          },
        });
        handles.push(handle);
        expect(entryErrors.length).toBeGreaterThan(0);
        for (const error of entryErrors)
          expect(error).toMatchObject({ code: expect.stringMatching(/^(EACCES|EPERM)$/) });
        if (send === undefined) throw new Error('the readable tree was not subscribed');
        handle.activate?.();
        send('change', 'control.md');
        expect(events).toEqual([{ kind: 'change', path: join(folder, 'control.md') }]);
        expect(recoveries).toBe(1);
        expect(errors).toEqual([]);
      } finally {
        restore();
      }
    },
  );

  test.skipIf(runningAsRoot).for(['after', 'before'] as const)(
    'an unreadable entry whose event arrives %s activation reports its failure without declaring the readable tree lost',
    async (arrival) => {
      const child = join(folder, 'private');
      const privateFile = join(child, 'note.md');
      mkdirSync(child);
      writeFileSync(privateFile, 'private bytes');
      writeFileSync(join(folder, 'control.md'), 'readable bytes');
      const events: Array<{ kind: string; path: string }> = [];
      const errors: unknown[] = [];
      const entryErrors: unknown[] = [];
      let recoveries = 0;
      let send: Parameters<typeof subscribeCoreFolderChanges>[0]['onEvent'] | undefined;
      const handle = await openNativeFolderWatcher({
        folder,
        ignored: () => false,
        excludedDirectories: new Map(),
        maxPendingPaths: 16,
        onEvent: (kind, path) => events.push({ kind, path }),
        onRecovery: () => {
          recoveries++;
        },
        onRootGone: () => {},
        onError: (error) => errors.push(error),
        onEntryError: (error) => entryErrors.push(error),
        subscribe: async (options) => {
          send = options.onEvent;
          return { close: async () => {} };
        },
      });
      handles.push(handle);
      if (send === undefined) throw new Error('the readable tree was not subscribed');
      if (arrival === 'before') send('change', join('private', 'note.md'));
      else handle.activate?.();
      expect(events).toEqual([]);
      const restoreEntry =
        process.platform === 'win32'
          ? restrictFilePermissions(privateFile, 0o400, ['ReadAttributes'])
          : () => {};
      try {
        const restore = restrictFilePermissions(child, 0o400, ['ReadData', 'Traverse']);
        try {
          if (arrival === 'before') handle.activate?.();
          else send('change', join('private', 'note.md'));
          expect(entryErrors).toHaveLength(1);
          expect(entryErrors[0]).toMatchObject({
            code: expect.stringMatching(/^(EACCES|EPERM)$/),
          });
          expect(recoveries).toBe(0);
          expect(errors).toEqual([]);
          send('change', 'control.md');
          expect(events).toEqual([{ kind: 'change', path: join(folder, 'control.md') }]);
        } finally {
          restore();
        }
      } finally {
        restoreEntry();
      }
    },
  );

  test('an absent root still rejects registration', async () => {
    rmSync(folder, { recursive: true });
    await expect(
      openNativeFolderWatcher({
        folder,
        ignored: () => false,
        excludedDirectories: new Map(),
        maxPendingPaths: 16,
        onEvent: () => {},
        onRecovery: () => {},
        onRootGone: () => {},
        onError: () => {},
        subscribe: async () => {
          throw new Error('an unusable root reached subscription');
        },
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
