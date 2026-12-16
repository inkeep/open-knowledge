import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { importProgressPath } from '@inkeep/openknowledge-core/brain-discovery';
import { statKeepsBirthTimesNow } from '@inkeep/openknowledge-daemon';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { preSquashLedger } from '@inkeep/openknowledge-sqlite-storage/db/pre-squash-ledger';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { initTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { useEarlierFolderLocator } from './in-folder-locator.test-helper.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';

const publication = vi.hoisted(() => ({ before: undefined as ((to: string) => void) | undefined }));

vi.mock('@inkeep/openknowledge-native-config', async (load) => {
  const actual = await load<typeof import('@inkeep/openknowledge-native-config')>();
  return {
    ...actual,
    publishFile: (...args: Parameters<typeof actual.publishFile>) => {
      publication.before?.(args[1]);
      actual.publishFile(...args);
    },
  };
});

vi.mock('@inkeep/openknowledge-sqlite-storage/db/migrations.generated', () => ({
  migrations: [{ hash: 'squashed', folderMillis: 2000000000000, sql: [] }],
}));

vi.mock('@inkeep/openknowledge-sqlite-storage/db/migrations-checkpoint.generated', async (load) => {
  const { migrationsCheckpoint } =
    await load<
      typeof import('@inkeep/openknowledge-sqlite-storage/db/migrations-checkpoint.generated')
    >();
  return {
    migrationsCheckpoint: {
      statements: [
        ...migrationsCheckpoint.statements,
        'DELETE FROM __drizzle_migrations',
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('squashed', 2000000000000)",
      ],
    },
  };
});

let folder: string;
let stateRoot: string;
let brain: OpenLocalBrain;
const open = async (progress?: Parameters<typeof openLocalBrain>[0]['onImportProgress']) => {
  brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    ...(progress && { onImportProgress: progress }),
  });
  return brain;
};

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-rebuild-folder-')));
  stateRoot = await realpath(await mkdtemp(join(tmpdir(), 'ok-rebuild-state-')));
  await writeFile(join(folder, 'note.md'), '# Disk\r\n');
});

afterEach(async () => {
  publication.before = undefined;
  brain?.close();
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function beforeSquash() {
  const old = await open();
  await old.db.transaction((tx) => {
    tx.query('DELETE FROM __drizzle_migrations');
    for (const [createdAt, hash] of preSquashLedger)
      tx.query('INSERT INTO __drizzle_migrations (hash,created_at) VALUES (?,?)', [
        hash,
        createdAt,
      ]);
  });
  const {
    rows: [{ doc_id }],
  } = await old.db.query<{ doc_id: string }>('SELECT doc_id FROM docs');
  old.close();
  const backups = join(stateRoot, 'backups', old.projectId);
  return { old, backups, doc_id };
}

test('rebuilds a retired ledger once, keeping the original identity, storage and unsynced page', async () => {
  await writeFile(join(folder, 'unsynced.md'), 'Missing on disk');
  const { old, backups } = await beforeSquash();
  await rm(join(folder, 'unsynced.md'));
  await mkdir(join(old.stateDirectory, 'assets'));
  await writeFile(join(old.stateDirectory, 'assets', 'data'), 'associated');
  const rebuilt = await open();
  expect(rebuilt.projectId).toBe(old.projectId);
  expect(rebuilt.generation).toBe(old.generation);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Disk\r\n');
  const { rows } = await rebuilt.db.query('SELECT doc_id FROM docs');
  expect(rows).toHaveLength(1);
  const directories = await readdir(backups);
  expect(directories).toHaveLength(1);
  const backup = join(backups, directories[0]);
  expect(rebuilt.rebuildBackup).toBe(backup);
  expect(rebuilt.rebuiltOnThisOpen).toBe(true);
  expect(await readFile(join(backup, 'assets', 'data'), 'utf8')).toBe('associated');
  expect(JSON.parse(await readFile(join(backup, 'manifest.json'), 'utf8'))).toMatchObject({
    formatVersion: 1,
    brainId: old.projectId,
    generation: old.generation,
    sourceFolder: folder,
    reason: 'migration-squash',
    timestamp: expect.any(String),
    appVersion: expect.any(String),
    schemaVersion: preSquashLedger.at(-1)?.[0],
  });
  const saved = openNodeSqliteDb(join(backup, 'project.sqlite'), { fileMustExist: true });
  try {
    expect((await saved.query('SELECT doc_id FROM docs')).rows).toHaveLength(2);
  } finally {
    saved.close();
  }
  rebuilt.close();
  const again = await open();
  expect((await again.db.query('SELECT doc_id FROM docs')).rows).toEqual(rows);
  expect(again.rebuildBackup).toBe(backup);
  expect(again.rebuiltOnThisOpen).toBeUndefined();
  expect(await readdir(backups)).toEqual(directories);
});

test('a new database and a normal search upgrade preserve the original page without backups', async () => {
  const fresh = await open();
  const page = await fresh.db.query('SELECT doc_id FROM docs');
  await fresh.db.query("UPDATE brains SET name='Unpublished name'");
  await fresh.db.query('DELETE FROM __local_search_migrations WHERE created_at = 1796933390413');
  fresh.close();
  const normal = await open();
  expect(await normal.db.query('SELECT doc_id FROM docs')).toEqual(page);
  expect(
    (
      await normal.db.query(
        'SELECT hash FROM __local_search_migrations WHERE created_at = 1796933390413',
      )
    ).rows,
  ).toHaveLength(1);
  expect((await normal.readDetails()).name).toBe('Unpublished name');
  await expect(readdir(join(stateRoot, 'backups'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('an unknown ledger is refused without a backup or replacement', async () => {
  const fresh = await open();
  await fresh.db.query("UPDATE __drizzle_migrations SET hash = 'unexpected'");
  fresh.close();
  await expect(open()).rejects.toMatchObject({ name: 'UnsupportedMigrationHistoryError' });
  await expect(readdir(join(stateRoot, 'backups'))).rejects.toMatchObject({ code: 'ENOENT' });
  const db = openNodeSqliteDb(fresh.db.file, { fileMustExist: true });
  try {
    expect((await db.query('SELECT hash FROM __drizzle_migrations')).rows).toEqual([
      { hash: 'unexpected' },
    ]);
  } finally {
    db.close();
  }
});

test('preserves a corrupt database and offers separate recovery without replacing it', async () => {
  const current = await open();
  current.close();
  const bytes = Buffer.alloc(4096, 42);
  await writeFile(current.db.file, bytes);
  await expect(open()).rejects.toMatchObject({
    code: 'brain-database-damaged',
    message: expect.stringMatching(/Recovery is not guaranteed.*new folder/),
  });
  const directory = join(stateRoot, 'backups', current.projectId);
  const [stamp] = await readdir(directory);
  expect(await readFile(join(directory, stamp, 'project.sqlite'))).toEqual(bytes);
  expect(await readFile(current.db.file)).toEqual(bytes);
  await expect(open()).rejects.toThrow(/Recovery is not guaranteed/);
  expect(await readdir(directory)).toEqual([stamp]);
  expect(JSON.parse(await readFile(join(directory, stamp, 'manifest.json'), 'utf8'))).toMatchObject(
    { reason: 'corruption', brainId: current.projectId },
  );
});

test('reports damage even if the backup fails and leaves the damaged database available for retry', async () => {
  const current = await open();
  current.close();
  const bytes = Buffer.alloc(4096, 42);
  await writeFile(current.db.file, bytes);
  const occupied = join(stateRoot, 'backups');
  await writeFile(occupied, 'occupied');
  await expect(open()).rejects.toMatchObject({
    code: 'brain-database-damaged',
    message: expect.stringMatching(
      /could not save a backup.*backups is a symbolic link or is not a folder.*Replace it with a real folder/,
    ),
  });
  expect(await readFile(current.db.file)).toEqual(bytes);
  await rm(occupied);
  await expect(open()).rejects.toThrow('kept a copy');
});

const pageOf = async (db: OpenLocalBrain['db'], name: string) => {
  const {
    rows: [{ page_size }],
  } = await db.query<{ page_size: number }>('PRAGMA page_size');
  const {
    rows: [{ rootpage }],
  } = await db.query<{ rootpage: number }>('SELECT rootpage FROM sqlite_master WHERE name = ?', [
    name,
  ]);
  return (rootpage - 1) * page_size;
};

test.each([
  {
    damage: 'a table the open reads after the migrations',
    prepare: async () => (await open()).close(),
    target: 'doc_mapping',
  },
  {
    damage: 'an index only the integrity check reads',
    prepare: beforeSquash,
    target: 'damaged_value',
  },
])(
  'keeps the database and its WAL as found when $damage is damaged',
  async ({ prepare, target }) => {
    await prepare();
    const { file } = brain.db;
    const db = openNodeSqliteDb(file, { fileMustExist: true });
    await db.query('CREATE TABLE damaged (value TEXT)');
    await db.query('CREATE UNIQUE INDEX damaged_value ON damaged (value)');
    await db.query("INSERT INTO damaged VALUES ('kept')");
    const offset = await pageOf(db, target);
    await db.query('PRAGMA wal_checkpoint(TRUNCATE)');
    await db.query("UPDATE brains SET description = 'Only in the WAL'");
    const main = await readFile(file);
    const wal = await readFile(`${file}-wal`);
    db.close();
    main[offset] = target === 'doc_mapping' ? 0xff : 0x0a;
    if (target === 'damaged_value') main.writeUInt16BE(0, offset + 3);
    await writeFile(file, main);
    await writeFile(`${file}-wal`, wal);

    await expect(open()).rejects.toMatchObject({
      code: 'brain-database-damaged',
      message: expect.stringMatching(/Recovery is not guaranteed/),
    });

    const backups = join(stateRoot, 'backups', brain.projectId);
    const [stamp] = await readdir(backups);
    expect(await readFile(join(backups, stamp, 'project.sqlite'))).toEqual(main);
    expect(await readFile(join(backups, stamp, 'project.sqlite-wal'))).toEqual(wal);
    expect(JSON.parse(await readFile(join(backups, stamp, 'manifest.json'), 'utf8'))).toMatchObject(
      {
        reason: 'corruption',
      },
    );
  },
);

test('defers a rebuild on the wrong branch and during a Git operation', async () => {
  initTestGitRepository(folder);
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  execFileSync('git', ['checkout', '-q', '-b', 'elsewhere'], { cwd: folder });
  await expect(open()).rejects.toMatchObject({ code: 'folder-sync-paused' });
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: folder });
  await writeFile(join(folder, '.git', 'MERGE_HEAD'), `${'0'.repeat(40)}\n`);
  await expect(open()).rejects.toMatchObject({ code: 'folder-sync-paused' });
  expect(await readFile(old.db.file)).toEqual(before);
  await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('refuses an empty import and retries safely after the files return', async () => {
  const { old } = await beforeSquash();
  await rm(join(folder, 'note.md'));
  await expect(open()).rejects.toThrow(/No pages/);
  await writeFile(join(folder, 'note.md'), 'Returned');
  expect((await open()).projectId).toBe(old.projectId);
});

test('a failed backup leaves the original database in place', async () => {
  const { old } = await beforeSquash();
  const before = await readFile(old.db.file);
  await writeFile(join(stateRoot, 'backups'), 'occupied');
  await expect(open()).rejects.toMatchObject({ code: 'unsafe-brain-metadata' });
  expect(await readFile(old.db.file)).toEqual(before);
  expect(await readFile(join(stateRoot, 'backups'), 'utf8')).toBe('occupied');
  await rm(join(stateRoot, 'backups'));
  expect((await open()).projectId).toBe(old.projectId);
});

test.each(['verifying', 'activating'])(
  'a stop while %s leaves the original and the verified backup readable through retry',
  async (phase) => {
    const { old, backups, doc_id } = await beforeSquash();
    await expect(
      open((progress) => {
        if (progress.phase === phase) throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    const [stamp] = await readdir(backups);
    const file = join(backups, stamp, 'project.sqlite');
    expect(await readdir(join(backups, stamp))).not.toContain('project.sqlite-shm');
    const saved = await readFile(file);
    expect(await readFile(old.db.file)).toEqual(saved);
    const retry = await open();
    expect(await readdir(backups)).toEqual([stamp]);
    const db = openNodeSqliteDb(file, { fileMustExist: true });
    try {
      expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([{ doc_id }]);
    } finally {
      db.close();
    }
    expect(await readFile(file)).toEqual(saved);
    expect(retry.projectId).toBe(old.projectId);
    expect((await retry.db.query('SELECT doc_id FROM docs')).rows).not.toEqual([{ doc_id }]);
  },
);

test('an unavailable folder keeps its backup and database untouched until it comes back', async () => {
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  const moved = join(stateRoot, 'elsewhere');
  await rename(folder, moved);
  await expect(open()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(old.db.file)).toEqual(before);
  await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
  await rename(moved, folder);
  expect((await open()).projectId).toBe(old.projectId);
});

test('a Git operation starting before publication keeps the old brain and allows retry', async () => {
  initTestGitRepository(folder);
  const { old, backups } = await beforeSquash();
  const marker = join(folder, '.git', 'MERGE_HEAD');
  await expect(
    open((progress) => {
      if (progress.phase === 'activating') writeFileSync(marker, '0'.repeat(40));
    }),
  ).rejects.toMatchObject({ code: 'folder-sync-paused' });
  const [first] = await readdir(backups);
  const saved = await readFile(join(backups, first, 'project.sqlite'));
  expect(await readFile(old.db.file)).toEqual(saved);
  await rm(marker);
  const retry = await open();
  expect(retry.projectId).toBe(old.projectId);
  expect(await readFile(join(backups, first, 'project.sqlite'))).toEqual(saved);
  expect(await readdir(backups)).toEqual([first]);
});

test('a process that stopped just before the switch leaves one backup and nothing behind after retry', async ({
  onTestFinished,
}) => {
  const { old } = await beforeSquash();
  const stopped = `${stateRoot}-stopped`;
  onTestFinished(() => rm(stopped, { recursive: true, force: true }));
  publication.before = (to) => {
    if (to === old.db.file) cpSync(stateRoot, stopped, { recursive: true });
  };
  (await open()).close();
  publication.before = undefined;
  const brains = join(stopped, 'brains');
  const left = async () =>
    (await readdir(brains, { recursive: true })).filter((path) => path.includes('.rebuild'));
  expect(await left()).not.toEqual([]);
  const backups = join(stopped, 'backups', old.projectId);
  const [stamp] = await readdir(backups);

  brain = await openLocalBrain({ projectDir: folder, folder, stateRoot: stopped });

  expect(brain.rebuildBackup).toBe(join(backups, stamp));
  expect(await readdir(backups)).toEqual([stamp]);
  expect(await left()).toEqual([]);
});

test('an edit made after a stopped rebuild goes into a second backup', async () => {
  const { old, backups } = await beforeSquash();
  await expect(
    open((progress) => {
      if (progress.phase === 'verifying') throw new Error('interrupted');
    }),
  ).rejects.toThrow('interrupted');
  const [first] = await readdir(backups);
  const saved = await readFile(join(backups, first, 'project.sqlite'));
  const edited = openNodeSqliteDb(old.db.file, { fileMustExist: true });
  await edited.query("UPDATE brains SET description = 'Edited after the stop'");
  edited.close();

  const retry = await open();

  expect(await readFile(join(backups, first, 'project.sqlite'))).toEqual(saved);
  expect(await readdir(backups)).toHaveLength(2);
  const second = openNodeSqliteDb(join(retry.rebuildBackup ?? '', 'project.sqlite'), {
    fileMustExist: true,
  });
  try {
    expect((await second.query('SELECT description FROM brains')).rows).toEqual([
      { description: 'Edited after the stop' },
    ]);
  } finally {
    second.close();
  }
});

test('a copy that fails partway leaves no backup, and the next open makes a complete one', async () => {
  const { old, backups } = await beforeSquash();
  const link = join(old.stateDirectory, 'unsupported');
  await symlink(folder, link, 'junction');

  await expect(open()).rejects.toMatchObject({
    code: 'brain-rebuild-deferred',
    message: expect.stringContaining(link),
  });

  expect(await readdir(backups)).toEqual([]);
  await rm(link);
  expect((await open()).projectId).toBe(old.projectId);
  expect(await readdir(backups)).toHaveLength(1);
});

test('reports progress before the backup starts, and the progress record stays out of it', async () => {
  const { old, backups } = await beforeSquash();
  const record = importProgressPath(old.stateDirectory);
  const startedBeforeBackup: boolean[] = [];
  const openReporting = (stopAt?: string) =>
    openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot,
      onImportStart: () => mkdirSync(dirname(record), { recursive: true }),
      onImportProgress: (progress) => {
        startedBeforeBackup.push(!existsSync(backups));
        writeFileSync(record, JSON.stringify(progress));
        if (progress.phase === stopAt) throw new Error('interrupted');
      },
    });

  await expect(openReporting('verifying')).rejects.toThrow('interrupted');

  expect(startedBeforeBackup[0]).toBe(true);
  const [stamp] = await readdir(backups);
  expect(await readdir(join(backups, stamp))).not.toContain('local');
  brain = await openReporting();
  expect(brain.rebuildBackup).toBe(join(backups, stamp));
});

test.skipIf(process.platform === 'linux' && !statKeepsBirthTimesNow())(
  'rebuilds a brain whose folder was moved since it was last open',
  async () => {
    const { old, backups } = await beforeSquash();
    const moved = `${folder}-moved`;
    await useEarlierFolderLocator(folder);
    await rename(folder, moved);
    folder = moved;

    const rebuilt = await open();

    expect(rebuilt.projectId).toBe(old.projectId);
    expect(rebuilt.folder).toBe(moved);
    expect(await readdir(backups)).toHaveLength(1);
  },
);

test('refuses to rebuild a brain from a copy of its folder', async () => {
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  const original = folder;
  await useEarlierFolderLocator(original);
  folder = `${original}-copy`;
  await cp(original, folder, { recursive: true });
  try {
    await expect(open()).rejects.toMatchObject({
      code: 'brain-rebuild-deferred',
      message: expect.stringContaining(original),
    });
    expect(await readFile(old.db.file)).toEqual(before);
    await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(folder, { recursive: true, force: true });
    folder = original;
  }
});

test('refuses to rebuild a Git folder whose brain never recorded a branch', async () => {
  initTestGitRepository(folder);
  const { old, backups } = await beforeSquash();
  const db = openNodeSqliteDb(old.db.file, { fileMustExist: true });
  await db.query('DELETE FROM local_branch_locks');
  db.close();
  const before = await readFile(old.db.file);

  await expect(open()).rejects.toMatchObject({ code: 'brain-rebuild-deferred' });

  expect(await readFile(old.db.file)).toEqual(before);
  await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a database another program is writing defers the rebuild without a backup', async () => {
  const { old, backups } = await beforeSquash();
  const before = await readFile(old.db.file);
  const holder = openNodeSqliteDb(old.db.file, { fileMustExist: true });
  try {
    await holder.query('BEGIN IMMEDIATE');
    await expect(open()).rejects.toMatchObject({
      code: 'brain-rebuild-deferred',
      message: expect.stringContaining('using the brain database'),
    });
    expect(await readFile(old.db.file)).toEqual(before);
    await expect(readdir(backups)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    holder.close();
  }
  expect((await open()).projectId).toBe(old.projectId);
});

test('a folder removed while the rebuild reads the files does not fail the open', async () => {
  for (let index = 1; index < 32; index++)
    await writeFile(join(folder, `page-${index}.md`), `# Page ${index}\n`);
  await mkdir(join(folder, 'z'));
  await writeFile(join(folder, 'z', 'last.md'), '# Last\n');
  await beforeSquash();

  const rebuilt = await open((progress) => {
    if (progress.phase === 'importing') rmSync(join(folder, 'z'), { recursive: true, force: true });
  });

  const { rows } = await rebuilt.db.query('SELECT doc_id FROM docs WHERE deleted_at IS NULL');
  expect(rows).toHaveLength(32);
  expect(rebuilt.rebuildBackup).toBeDefined();
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder the cleanup cannot remove does not hide why the rebuild stopped',
  async () => {
    initTestGitRepository(folder);
    const { old } = await beforeSquash();
    const marker = join(folder, '.git', 'MERGE_HEAD');
    const brains = dirname(old.stateDirectory);
    try {
      await expect(
        open((progress) => {
          if (progress.phase !== 'activating') return;
          writeFileSync(marker, '0'.repeat(40));
          chmodSync(brains, 0o500);
        }),
      ).rejects.toMatchObject({ code: 'folder-sync-paused' });
    } finally {
      chmodSync(brains, 0o700);
    }
    await rm(marker);
    expect((await open()).projectId).toBe(old.projectId);
  },
);
