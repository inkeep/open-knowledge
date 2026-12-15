import { execFileSync } from 'node:child_process';
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { listing, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const parentListings = vi.hoisted(
  (): {
    armed?: {
      readonly path: string;
      readonly names: (readonly string[])[];
      readonly beforeListing: (index: number) => void;
      readonly afterListing: (index: number) => void;
    };
  } => ({}),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = new Proxy(fs.readdir, {
    async apply(read, receiver, args) {
      const armed = parentListings.armed;
      const caller =
        armed && args[0] === armed.path && args[1]?.withFileTypes
          ? new Error().stack?.split('\n')[2]?.trimStart()
          : undefined;
      if (armed === undefined || !caller?.startsWith('at walkFolder ('))
        return Reflect.apply(read, receiver, args);
      const index = armed.names.length;
      armed.beforeListing(index);
      const entries: Dirent[] = await Reflect.apply(read, receiver, args);
      armed.names.push(entries.map((entry) => entry.name).sort());
      armed.afterListing(index);
      return entries;
    },
  });
  return { ...fs, readdir, default: { ...fs, readdir } };
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PAGE = '# Page\n\nWritten by the person.\n';

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function linkOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function folderOnDisk(folder: string) {
  return {
    names: listing(folder),
    page: readOrNull(join(folder, 'page.md'))?.toString('utf8') ?? null,
    picture: readOrNull(join(folder, 'pic.png')),
    link: linkOrNull(join(folder, 'shortcut')),
  };
}

async function catalogAtSub(host: LocalFolderHost) {
  const db = host.localBrain.project.db;
  const { rows: folders } = await db.query<{ folder_id: string; deleted: number }>(
    "SELECT folder_id, deleted_at IS NOT NULL AS deleted FROM folders WHERE name = 'sub' AND parent_folder_id IS NULL ORDER BY created_at, folder_id",
    [],
  );
  const children = async (table: 'docs' | 'assets' | 'symlinks', folderId: string) =>
    (
      await db.query<{ name: string; deleted: number }>(
        `SELECT name, deleted_at IS NOT NULL AS deleted FROM ${table} WHERE parent_folder_id = ? ORDER BY name, created_at`,
        [folderId],
      )
    ).rows.map(({ name, deleted }) => (deleted ? `${name} deleted` : name));
  return Promise.all(
    folders.map(async ({ folder_id, deleted }) => ({
      folder: deleted ? 'deleted' : 'live',
      pages: await children('docs', folder_id),
      pictures: await children('assets', folder_id),
      links: await children('symlinks', folder_id),
    })),
  );
}

async function livePageId(host: LocalFolderHost): Promise<string | undefined> {
  const { rows } = await host.localBrain.project.db.query<{ doc_id: string }>(
    `SELECT d.doc_id FROM docs d JOIN folders f ON f.folder_id = d.parent_folder_id
    WHERE f.name = 'sub' AND f.parent_folder_id IS NULL AND f.deleted_at IS NULL
      AND d.name = 'page.md' AND d.deleted_at IS NULL`,
    [],
  );
  return rows[0]?.doc_id;
}

async function pageInBrain(host: LocalFolderHost, docId: string): Promise<string> {
  const { rows } = await host.localBrain.project.db.query<{ deleted: number }>(
    'SELECT deleted_at IS NOT NULL AS deleted FROM docs WHERE doc_id = ?',
    [docId],
  );
  return rows[0] === undefined ? 'absent' : rows[0].deleted ? 'deleted' : 'live';
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

async function settledFolder(withPage: boolean, { gitRepository = false } = {}) {
  const sandbox = await makeFolderHostSandbox(
    gitRepository ? {} : { 'top.md': '# Top\n', ...(withPage ? { 'sub/page.md': PAGE } : {}) },
    'ok-folder-back-mid-pass-',
  );
  onTestFinished(() => sandbox.close());
  const folder = join(sandbox.folder, 'sub');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'pic.png'), PNG);
  symlinkSync('pic.png', join(folder, 'shortcut'));
  if (gitRepository) {
    git(sandbox.folder, 'init', '-q', '-b', 'main');
    git(sandbox.folder, 'add', '.');
    git(sandbox.folder, 'commit', '-q', '-m', 'seed');
  }
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  await files.reconcile();
  expect(await catalogAtSub(host)).toEqual([
    {
      folder: 'live',
      pages: withPage ? ['page.md'] : [],
      pictures: ['pic.png'],
      links: ['shortcut'],
    },
  ]);
  return { sandbox, host, files, folder };
}

const PAGES_AND_FILES = 'its pages in the brain and every file';
const FILES = 'every file';

test.each<{
  holds: string;
  withPage: boolean;
  away: 0 | 1 | 2;
  listings: string;
  takes?: 1 | 2;
  checksPage: boolean;
  keeps: string;
}>([
  {
    holds: 'a page, a picture and a link',
    withPage: true,
    away: 0,
    listings: 'none',
    checksPage: true,
    keeps: PAGES_AND_FILES,
  },
  {
    holds: 'a page, a picture and a link',
    withPage: true,
    away: 1,
    listings: 'the first',
    takes: 2,
    checksPage: true,
    keeps: PAGES_AND_FILES,
  },
  {
    holds: 'a page, a picture and a link',
    withPage: true,
    away: 2,
    listings: 'both',
    takes: 2,
    checksPage: false,
    keeps: FILES,
  },
  {
    holds: 'a picture and a link',
    withPage: false,
    away: 0,
    listings: 'none',
    checksPage: false,
    keeps: FILES,
  },
  {
    holds: 'a picture and a link',
    withPage: false,
    away: 1,
    listings: 'the only one',
    takes: 1,
    checksPage: false,
    keeps: FILES,
  },
])(
  'a folder holding $holds that is away from the brain folder for $listings of the listings one sync pass takes of its parent, and back unchanged before that pass ends, keeps $keeps on disk with its bytes',
  async ({ withPage, away, takes, checksPage }) => {
    const { sandbox, host, files, folder } = await settledFolder(withPage);
    const pageId = withPage ? await livePageId(host) : undefined;
    expect(pageId === undefined).toBe(!withPage);
    const before = folderOnDisk(folder);
    expect(before).toEqual({
      names: withPage ? ['page.md', 'pic.png', 'shortcut'] : ['pic.png', 'shortcut'],
      page: withPage ? PAGE : null,
      picture: PNG,
      link: 'pic.png',
    });
    const aside = join(sandbox.root, 'sub-away');
    const inode = lstatSync(folder).ino;
    const names: (readonly string[])[] = [];
    let restoredInode: number | undefined;
    onTestFinished(() => {
      delete parentListings.armed;
    });
    parentListings.armed = {
      path: sandbox.folder,
      names,
      beforeListing: (index) => {
        if (index === 0 && away > 0) renameSync(folder, aside);
      },
      afterListing: (index) => {
        if (index !== away - 1) return;
        renameSync(aside, folder);
        restoredInode = lstatSync(folder).ino;
      },
    };

    await files.reconcile();
    delete parentListings.armed;
    const after = folderOnDisk(folder);

    expect({
      subListed: names.slice(0, Math.max(away, 1)).map((listed) => listed.includes('sub')),
      restoredInode,
      ...(takes === undefined ? {} : { listingsTaken: names.length }),
    }).toEqual({
      subListed: away === 0 ? [true] : Array.from({ length: away }, () => false),
      restoredInode: away === 0 ? undefined : inode,
      ...(takes === undefined ? {} : { listingsTaken: takes }),
    });
    expect(
      {
        onDisk: after,
        pageInBrain:
          checksPage && pageId !== undefined ? await pageInBrain(host, pageId) : undefined,
      },
      JSON.stringify(await catalogAtSub(host)),
    ).toEqual({
      onDisk: before,
      pageInBrain: checksPage ? 'live' : undefined,
    });
  },
);

test('a folder holding a picture and a link that is away for a whole sync pass in a Git brain, which stops before marking the folder deleted because a Git command started, keeps every file on disk with its bytes once it is back for the next pass', async () => {
  const { sandbox, host, files, folder } = await settledFolder(false, { gitRepository: true });
  const before = folderOnDisk(folder);
  expect(before).toEqual({
    names: ['pic.png', 'shortcut'],
    page: null,
    picture: PNG,
    link: 'pic.png',
  });
  const aside = join(sandbox.root, 'sub-away');
  const lock = join(sandbox.folder, '.git', 'index.lock');
  const names: (readonly string[])[] = [];
  onTestFinished(() => {
    delete parentListings.armed;
  });
  parentListings.armed = {
    path: sandbox.folder,
    names,
    beforeListing: (index) => {
      if (index === 0) renameSync(folder, aside);
    },
    afterListing: (index) => {
      if (index === 0) writeFileSync(lock, '');
    },
  };

  const stopped = await files.reconcile();
  delete parentListings.armed;

  expect({
    subListed: names.slice(0, 1).map((listed) => listed.includes('sub')),
    fenced: stopped.fenced?.reasons,
    catalog: await catalogAtSub(host),
  }).toEqual({
    subListed: [false],
    fenced: ['git-transition-in-progress'],
    catalog: [{ folder: 'live', pages: [], pictures: ['pic.png'], links: ['shortcut'] }],
  });

  rmSync(lock);
  renameSync(aside, folder);
  await files.reconcile();

  expect(folderOnDisk(folder), JSON.stringify(await catalogAtSub(host))).toEqual(before);
});

test('an empty folder that is away from the brain folder for the only listing one sync pass takes of its parent, and back unchanged before that pass ends, is still on disk after that pass', async () => {
  const sandbox = await makeFolderHostSandbox({ 'top.md': '# Top\n' }, 'ok-folder-back-mid-pass-');
  onTestFinished(() => sandbox.close());
  const folder = join(sandbox.folder, 'sub');
  mkdirSync(folder);
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  await files.reconcile();
  expect(await catalogAtSub(host)).toEqual([
    { folder: 'live', pages: [], pictures: [], links: [] },
  ]);
  const aside = join(sandbox.root, 'sub-away');
  const inode = lstatSync(folder).ino;
  const names: (readonly string[])[] = [];
  let restoredInode: number | undefined;
  onTestFinished(() => {
    delete parentListings.armed;
  });
  parentListings.armed = {
    path: sandbox.folder,
    names,
    beforeListing: (index) => {
      if (index === 0) renameSync(folder, aside);
    },
    afterListing: (index) => {
      if (index !== 0) return;
      renameSync(aside, folder);
      restoredInode = lstatSync(folder).ino;
    },
  };

  await files.reconcile();
  delete parentListings.armed;

  expect({
    subListed: names.map((listed) => listed.includes('sub')),
    restoredInode,
    catalog: await catalogAtSub(host),
    onDisk: listing(folder),
  }).toEqual({
    subListed: [false],
    restoredInode: inode,
    catalog: [{ folder: 'deleted', pages: [], pictures: [], links: [] }],
    onDisk: [],
  });
});
