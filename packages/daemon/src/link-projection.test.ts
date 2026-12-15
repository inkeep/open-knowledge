import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from './custody-store.ts';
import { type DiskLinkFs, NODE_DISK_LINK_FS } from './disk-links.ts';
import { type LinkProjectionDeps, projectLinkRows } from './link-projection.ts';

let root: string;
let folder: string;
let trashDir: string;
let store: CustodyStore;
let deps: LinkProjectionDeps;
let cloudHolds: Map<string, string>;
let held: { path: string; unbacked: readonly string[] }[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-link-projection-')));
  folder = join(root, 'folder');
  trashDir = join(root, 'trash');
  mkdirSync(join(folder, 'docs'), { recursive: true });
  store = CustodyStore.open(join(root, 'custody.db'));
  cloudHolds = new Map();
  held = [];
  deps = {
    root: folder,
    workspaceId: 'ws',
    custody: store.symlinks,
    land: (_relPath, effect) => effect(),
    removed: () => {},
    failed: (_relPath, error) => {
      throw error;
    },
    backedUp: (relPath, bytes) => cloudHolds.get(relPath) === Buffer.from(bytes).toString(),
    trash: async (relPath) => {
      mkdirSync(dirname(join(trashDir, relPath)), { recursive: true });
      renameSync(join(folder, relPath), join(trashDir, relPath));
    },
    held: (path, unbacked) => held.push({ path, unbacked }),
  };
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const onDisk = (relPath: string): boolean =>
  lstatSync(join(folder, relPath), { throwIfNoEntry: false }) !== undefined;

const put = (relPath: string, content: string): void => {
  mkdirSync(dirname(join(folder, relPath)), { recursive: true });
  writeFileSync(join(folder, relPath), content);
};

test('a written link whose row is gone stays on disk until a complete listing shows it gone', async () => {
  await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);
  expect(readlinkSync(join(folder, 'notes'))).toBe('docs');

  await projectLinkRows(deps, [], false);
  expect(readlinkSync(join(folder, 'notes'))).toBe('docs');
  expect(store.symlinks.read('ws', 'notes')?.diskTarget).toBe('docs');

  await projectLinkRows(deps, [], true);
  expect(onDisk('notes')).toBe(false);
  expect(store.symlinks.read('ws', 'notes')).toBe(null);
  expect(onDisk('docs')).toBe(true);
});

test('a written link deleted from disk stays deleted with its custody kept for intake, while a row never written reaches disk', async () => {
  await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);
  expect(readlinkSync(join(folder, 'notes'))).toBe('docs');
  const written = store.symlinks.read('ws', 'notes');
  rmSync(join(folder, 'notes'));

  await projectLinkRows(
    deps,
    [
      { path: 'fresh', target: 'docs' },
      { path: 'notes', target: 'docs' },
    ],
    true,
  );

  expect(onDisk('notes')).toBe(false);
  expect(store.symlinks.read('ws', 'notes')).toEqual(written);
  expect(readlinkSync(join(folder, 'fresh'))).toBe('docs');
  expect(store.symlinks.read('ws', 'fresh')?.diskTarget).toBe('docs');
  expect(onDisk('docs')).toBe(true);
});

test('a link row over a folder holding only Finder and Windows junk and emptied folders becomes the link', async () => {
  put('notes/.DS_Store', 'finder');
  put('notes/old/Thumbs.db', 'thumbs');
  put('notes/old/deeper/desktop.ini', 'ini');

  await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);

  expect(readlinkSync(join(folder, 'notes'))).toBe('docs');
  expect(held).toEqual([]);
  expect(onDisk('docs')).toBe(true);
  expect(store.symlinks.read('ws', 'notes')?.diskTarget).toBe('docs');
});

test('a link row over a folder whose files the cloud holds moves them to the trash and becomes the link', async () => {
  put('notes/.DS_Store', 'finder');
  put('notes/a.md', '# a');
  put('notes/sub/icon.png', 'png');
  cloudHolds.set('notes/a.md', '# a').set('notes/sub/icon.png', 'png');

  await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);

  expect(readlinkSync(join(folder, 'notes'))).toBe('docs');
  expect(readFileSync(join(trashDir, 'notes/a.md'), 'utf8')).toBe('# a');
  expect(readFileSync(join(trashDir, 'notes/sub/icon.png'), 'utf8')).toBe('png');
  expect(held).toEqual([]);
});

test('a link row over a folder holding bytes the cloud does not hold keeps the folder and reports what holds it', async () => {
  put('notes/.DS_Store', 'finder');
  put('notes/a.md', '# a edited');
  put('notes/synced.md', 'synced');
  cloudHolds.set('notes/a.md', '# a').set('notes/synced.md', 'synced');

  await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);

  expect(held).toEqual([{ path: 'notes', unbacked: ['notes/a.md'] }]);
  expect(lstatSync(join(folder, 'notes')).isDirectory()).toBe(true);
  expect(readFileSync(join(folder, 'notes/a.md'), 'utf8')).toBe('# a edited');
  expect(readFileSync(join(folder, 'notes/synced.md'), 'utf8')).toBe('synced');
  expect(onDisk('notes/.DS_Store')).toBe(true);
  expect(store.symlinks.read('ws', 'notes')).toBe(null);
});

function refusingSymlinks(): { fs: DiskLinkFs; types: string[] } {
  const types: string[] = [];
  return {
    types,
    fs: {
      ...NODE_DISK_LINK_FS,
      symlink: (target, path, type) => {
        types.push(type);
        if (type !== 'junction')
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        NODE_DISK_LINK_FS.symlink(target, path, type);
      },
    },
  };
}

test('a folder link refused as a symlink lands as a junction that the next pass reads as unchanged', async () => {
  const { fs, types } = refusingSymlinks();
  writeFileSync(join(folder, 'docs', 'a.md'), '# a');
  const rows = [{ path: 'notes', target: './docs/' }];

  await projectLinkRows({ ...deps, fs }, rows, true);
  const written = store.symlinks.read('ws', 'notes');
  await projectLinkRows({ ...deps, fs }, rows, true);

  expect(types).toEqual(['dir', 'junction']);
  expect(written).toMatchObject({
    target: './docs/',
    diskTarget: readlinkSync(join(folder, 'notes')),
    diskForm: 'junction',
    diskType: 'dir',
  });
  expect(written?.diskTarget).toBe(join(folder, 'docs'));
  expect(isAbsolute(written?.diskTarget ?? '')).toBe(true);
  expect(store.symlinks.read('ws', 'notes')).toEqual(written);
  expect(readFileSync(join(folder, 'notes', 'a.md'), 'utf8')).toBe('# a');
});

test('a dangling folder link refused as a symlink waits, and lands as a junction once its target is a folder', async () => {
  const { fs, types } = refusingSymlinks();
  const failures: string[] = [];
  const refusing = { ...deps, fs, failed: (relPath: string) => failures.push(relPath) };
  const rows = [{ path: 'notes', target: 'later' }];

  await projectLinkRows(refusing, rows, true);
  expect(failures).toEqual(['notes']);
  expect(onDisk('notes')).toBe(false);

  mkdirSync(join(folder, 'later'));
  await projectLinkRows(refusing, rows, true);

  expect(types).toEqual(['file', 'dir', 'junction']);
  expect(store.symlinks.read('ws', 'notes')).toMatchObject({
    diskForm: 'junction',
    diskType: 'dir',
  });
});

test('a folder link written while its target was missing is rewritten as a folder link once the target is a folder', async () => {
  const types: string[] = [];
  const fs: DiskLinkFs = {
    ...NODE_DISK_LINK_FS,
    symlink: (target, path, type) => {
      types.push(type);
      NODE_DISK_LINK_FS.symlink(target, path, type);
    },
  };
  const rows = [{ path: 'notes', target: 'later' }];

  await projectLinkRows({ ...deps, fs }, rows, true);
  expect(store.symlinks.read('ws', 'notes')?.diskType).toBe('file');

  mkdirSync(join(folder, 'later'));
  await projectLinkRows({ ...deps, fs }, rows, true);
  await projectLinkRows({ ...deps, fs }, rows, true);

  expect(types).toEqual(['file', 'dir']);
  expect(readlinkSync(join(folder, 'notes'))).toBe('later');
  expect(store.symlinks.read('ws', 'notes')).toMatchObject({
    diskForm: 'symlink',
    diskType: 'dir',
  });
});

const refusingEveryLink: DiskLinkFs = {
  ...NODE_DISK_LINK_FS,
  symlink: () => {
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  },
};

const text = (relPath: string): string => readFileSync(join(folder, relPath), 'utf8');

describe('a link the OS refuses to write as a link', () => {
  const fileRows = [{ path: 'top.md', target: 'docs/a.md' }];
  const project = (rows: readonly { path: string; target: string }[], complete = true) =>
    projectLinkRows({ ...deps, fs: refusingEveryLink }, rows, complete);

  test('lands as a managed copy of a file target that the next pass leaves alone', async () => {
    put('docs/a.md', '# a');

    await project(fileRows);
    const written = store.symlinks.read('ws', 'top.md');
    const inode = lstatSync(join(folder, 'top.md')).ino;
    await project(fileRows);

    expect(text('top.md')).toBe('# a');
    expect(lstatSync(join(folder, 'top.md')).isFile()).toBe(true);
    expect(written).toMatchObject({
      target: 'docs/a.md',
      diskForm: 'managed-copy',
      diskType: 'file',
    });
    expect(store.symlinks.read('ws', 'top.md')).toEqual(written);
    expect(lstatSync(join(folder, 'top.md')).ino).toBe(inode);
  });

  test('refreshes an unedited managed copy when its target changes', async () => {
    put('docs/a.md', '# a');
    await project(fileRows);

    put('docs/a.md', '# a, changed in the store');
    await project(fileRows);

    expect(text('top.md')).toBe('# a, changed in the store');
    expect(text('docs/a.md')).toBe('# a, changed in the store');
    expect(held).toEqual([]);
  });

  test('writes an edit made to a managed copy to the link target', async () => {
    put('docs/a.md', '# a');
    await project(fileRows);

    put('top.md', '# a, edited through the copy');
    await project(fileRows);
    const recorded = store.symlinks.read('ws', 'top.md');
    await project(fileRows);

    expect(text('docs/a.md')).toBe('# a, edited through the copy');
    expect(text('top.md')).toBe('# a, edited through the copy');
    expect(store.symlinks.read('ws', 'top.md')).toEqual(recorded);
    expect(held).toEqual([]);
  });

  test('holds a managed copy whose target also changed and overwrites neither', async () => {
    put('docs/a.md', '# a');
    await project(fileRows);

    put('top.md', '# a, edited through the copy');
    put('docs/a.md', '# a, changed in the store');
    await project(fileRows);

    expect(held).toEqual([{ path: 'top.md', unbacked: ['top.md'] }]);
    expect(text('top.md')).toBe('# a, edited through the copy');
    expect(text('docs/a.md')).toBe('# a, changed in the store');
  });

  test('copies a folder target, and an edit that adds and removes files in the copy reaches the target folder', async () => {
    put('docs/a.md', '# a');
    put('docs/sub/b.md', '# b');
    const rows = [{ path: 'notes', target: 'docs' }];
    await project(rows);
    expect(store.symlinks.read('ws', 'notes')).toMatchObject({
      diskForm: 'managed-copy',
      diskType: 'dir',
    });

    put('notes/new.md', '# new');
    rmSync(join(folder, 'notes/sub/b.md'));
    put('notes/a.md', '# a, edited');
    await project(rows);

    expect(text('docs/new.md')).toBe('# new');
    expect(text('docs/a.md')).toBe('# a, edited');
    expect(onDisk('docs/sub/b.md')).toBe(false);
    expect(held).toEqual([]);

    rmSync(join(folder, 'docs/new.md'));
    await project(rows);
    expect(onDisk('notes/new.md')).toBe(false);
    expect(text('notes/a.md')).toBe('# a, edited');
  });

  test('a real link that replaced a managed copy is recorded as a symlink, not as a copy', async () => {
    put('docs/a.md', '# a');
    await project(fileRows);
    rmSync(join(folder, 'top.md'));
    symlinkSync('docs/a.md', join(folder, 'top.md'));

    await projectLinkRows({ ...deps, fs: NODE_DISK_LINK_FS }, fileRows, true);

    expect(store.symlinks.read('ws', 'top.md')).toMatchObject({
      target: 'docs/a.md',
      diskTarget: join('docs', 'a.md'),
      diskForm: 'symlink',
      diskType: null,
    });
  });

  test('a managed copy whose row is gone is removed when unedited and kept as plain content when edited', async () => {
    put('docs/a.md', '# a');
    put('docs/b.md', '# b');
    const rows = [
      { path: 'one.md', target: 'docs/a.md' },
      { path: 'two.md', target: 'docs/b.md' },
    ];
    await project(rows);
    put('two.md', '# b, edited through the copy and not yet pushed');

    await project([], false);
    expect(onDisk('one.md')).toBe(true);

    await projectLinkRows({ ...deps, fs: refusingEveryLink }, [], true);

    expect(onDisk('one.md')).toBe(false);
    expect(text('two.md')).toBe('# b, edited through the copy and not yet pushed');
    expect(store.symlinks.list('ws')).toEqual([]);
    expect(text('docs/a.md')).toBe('# a');
  });
});

describe('two link rows whose chain climbs above the folder only through each other', () => {
  test.each([
    ['the climbing link sorts first', 'a/L'],
    ['the link it climbs through sorts first', 'a/m'],
  ])(
    '%s: neither write order leaves a link that resolves above the folder',
    async (_order, climber) => {
      mkdirSync(join(folder, 'a/b'), { recursive: true });
      mkdirSync(join(folder, 'c'), { recursive: true });
      const refused: string[] = [];
      const removed: string[] = [];
      deps = {
        ...deps,
        failed: (relPath) => void refused.push(relPath),
        removed: (relPath) => void removed.push(relPath),
      };

      await projectLinkRows(
        deps,
        [
          { path: climber, target: 'b/x/../../../foo' },
          { path: 'a/b/x', target: '../../c' },
        ],
        true,
      );

      expect(realpathSync(join(folder, 'a/b/x'))).toBe(join(folder, 'c'));
      expect(onDisk(climber)).toBe(false);
      expect(store.symlinks.read('ws', climber)).toBe(null);
      expect([...refused, ...removed]).toEqual([climber]);
    },
  );

  test.each([
    ['the climbing link sorts first', 'a/L'],
    ['the link it climbs through sorts first', 'a/m'],
  ])(
    '%s: a folder the chain names that does not exist yet still counts as climbing out',
    async (_order, climber) => {
      mkdirSync(join(folder, 'a/b'), { recursive: true });
      deps = { ...deps, failed: () => {} };

      await projectLinkRows(
        deps,
        [
          { path: climber, target: 'b/x/../../../secret' },
          { path: 'a/b/x', target: '../../c' },
        ],
        true,
      );
      mkdirSync(join(folder, 'c'));

      expect(readlinkSync(join(folder, 'a/b/x'))).toBe(join('..', '..', 'c'));
      expect(onDisk(climber)).toBe(false);
      expect(store.symlinks.read('ws', climber)).toBe(null);
    },
  );
});

test('a held link that now resolves above the folder leaves disk and custody together, reported as removed', async () => {
  mkdirSync(join(folder, 'a/b/q'), { recursive: true });
  const refused: string[] = [];
  const removed: string[] = [];
  deps = {
    ...deps,
    failed: (relPath) => void refused.push(relPath),
    removed: (relPath) => void removed.push(relPath),
  };
  await projectLinkRows(deps, [{ path: 'a/L', target: 'b/q' }], true);
  expect(store.symlinks.read('ws', 'a/L')).not.toBe(null);

  rmSync(join(folder, 'a/b'), { recursive: true });
  symlinkSync('../..', join(folder, 'a/b'));
  await projectLinkRows(deps, [{ path: 'a/L', target: 'b/q' }], true);

  expect(onDisk('a/L')).toBe(false);
  expect(store.symlinks.read('ws', 'a/L')).toBe(null);
  expect(removed).toEqual(['a/L']);
  expect(refused).toEqual([]);
});

describe('a link the projector cannot read', () => {
  const unreadable = Object.assign(new Error('i/o error'), { code: 'EIO' });
  const unreadableFs: DiskLinkFs = {
    ...NODE_DISK_LINK_FS,
    readlink: () => {
      throw unreadable;
    },
  };

  test('is reported as failed for a listed row, and its link and custody stay as they were', async () => {
    await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);
    const before = store.symlinks.read('ws', 'notes');
    const failures: [string, unknown][] = [];

    await projectLinkRows(
      {
        ...deps,
        fs: unreadableFs,
        failed: (relPath, error) => void failures.push([relPath, error]),
      },
      [{ path: 'notes', target: 'other' }],
      true,
    );

    expect(failures).toEqual([['notes', unreadable]]);
    expect(store.symlinks.read('ws', 'notes')).toEqual(before);
    expect(readlinkSync(join(folder, 'notes'))).toBe('docs');
  });

  test('is reported as failed when its row is no longer listed, and its link and custody stay as they were', async () => {
    await projectLinkRows(deps, [{ path: 'notes', target: 'docs' }], true);
    const before = store.symlinks.read('ws', 'notes');
    const failures: [string, unknown][] = [];

    await projectLinkRows(
      {
        ...deps,
        fs: unreadableFs,
        failed: (relPath, error) => void failures.push([relPath, error]),
      },
      [],
      true,
    );

    expect(failures).toEqual([['notes', unreadable]]);
    expect(store.symlinks.read('ws', 'notes')).toEqual(before);
    expect(readlinkSync(join(folder, 'notes'))).toBe('docs');
  });
});
