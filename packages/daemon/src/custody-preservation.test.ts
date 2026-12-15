import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CustodyTooNewError } from './custody-errors.ts';
import {
  fixtureSql,
  writeCustody,
  writeCustodyWithRowsOnlyInTheLog,
} from './custody-fixtures.test-helper.ts';
import {
  discardCustody,
  FolderSyncBackupError,
  FolderSyncStateError,
} from './custody-preservation.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const BRAIN = 'brain-1';
const logger = createDaemonLogger('custody-preservation-test', { level: 'silent' });
const cloud = vi.fn(async (url: string) =>
  new URL(url).pathname.endsWith('/files')
    ? Response.json({ items: [], nextCursor: null, folderRevision: null })
    : new Response(null, { status: 404 }),
);

let root: string;
let folder: string;
let stateDir: string;
let backupsRoot: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-custody-preservation-')));
  folder = join(root, 'folder');
  stateDir = join(root, 'state');
  backupsRoot = join(root, 'home', 'backups');
  mkdirSync(folder);
  mkdirSync(stateDir);
  writeFileSync(join(folder, 'note.md'), '# Not in Cloud yet\n');
  cloud.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const custodyPath = () => join(stateDir, 'custody.db');

const start = (target: { folder?: string; stateDir?: string } = {}) =>
  SyncCoordinator.start({
    folder: target.folder ?? folder,
    stateDir: target.stateDir ?? stateDir,
    backupsRoot,
    workspaceId: BRAIN,
    serverUrl: 'http://127.0.0.1:1',
    folderSync: 'legacy-local',
    changeDriven: false,
    logger,
    transport: { fetch: cloud },
  });

async function refusedStart(target?: Parameters<typeof start>[0]): Promise<FolderSyncStateError> {
  const refusal = await start(target).then(
    () => expect.unreachable('folder sync started'),
    (error: unknown) => error,
  );
  if (!(refusal instanceof FolderSyncStateError)) throw refusal;
  return refusal;
}

const keptBackups = () =>
  existsSync(join(backupsRoot, BRAIN)) ? readdirSync(join(backupsRoot, BRAIN)) : [];

async function healthyCustody(): Promise<void> {
  const coordinator = await start();
  await coordinator.initialScanSettled;
  await coordinator.stop();
}

function damagePage(table: string): void {
  const db = new DatabaseSync(custodyPath(), { readOnly: true });
  const found = db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(table);
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size);
  db.close();
  const file = openSync(custodyPath(), 'r+');
  writeSync(file, Buffer.alloc(pageSize, 9), 0, pageSize, (Number(found?.rootpage) - 1) * pageSize);
  closeSync(file);
}

function olderBetaCustody(): void {
  discardCustody(custodyPath());
  writeCustody(custodyPath(), fixtureSql('custody-v15'));
}

function olderBetaCustodyWithRowsOnlyInTheWal(): void {
  const live = join(root, 'live.db');
  writeCustodyWithRowsOnlyInTheLog(live, fixtureSql('custody-v15'));
  copyFileSync(live, custodyPath());
  copyFileSync(`${live}-wal`, `${custodyPath()}-wal`);
}

test.each([
  ['is not a database', () => writeFileSync(custodyPath(), Buffer.alloc(8192, 7))],
  [
    'lost its second half',
    async () => {
      await healthyCustody();
      truncateSync(custodyPath(), Math.floor(readFileSync(custodyPath()).length / 2));
    },
  ],
])(
  'a custody.db that %s stays as it is, is backed up once, and stops folder sync',
  async (_damage, damage) => {
    await damage();
    const original = readFileSync(custodyPath());
    cloud.mockClear();

    const refusal = await refusedStart();

    expect(refusal.kind).toBe('damaged');
    expect(refusal.message).toContain(refusal.backup);
    expect(readFileSync(join(refusal.backup, 'custody.db'))).toEqual(original);
    expect(readFileSync(custodyPath())).toEqual(original);
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# Not in Cloud yet\n');
    expect(cloud).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(join(refusal.backup, 'manifest.json'), 'utf8'))).toMatchObject({
      formatVersion: 1,
      contents: 'folder-sync-state',
      brainId: BRAIN,
      sourceFolder: folder,
      stateDirectory: stateDir,
      reason: 'damaged',
      timestamp: expect.any(String),
      appVersion: expect.any(String),
    });

    expect((await refusedStart()).backup).toBe(refusal.backup);
    expect((await refusedStart()).backup).toBe(refusal.backup);
    expect(keptBackups()).toHaveLength(1);
    expect(readFileSync(custodyPath())).toEqual(original);
  },
);

test('damage SQLite reports only after the database opened is backed up once too', async () => {
  await healthyCustody();
  damagePage('conflict_record');

  const refusal = await refusedStart();

  expect(refusal.kind).toBe('damaged');
  expect((await refusedStart()).backup).toBe(refusal.backup);
  expect((await refusedStart()).backup).toBe(refusal.backup);
  expect(keptBackups()).toHaveLength(1);
});

test('folder sync starts again once a damaged custody.db was replaced by a good one', async () => {
  await healthyCustody();
  const good = readFileSync(custodyPath());
  writeFileSync(custodyPath(), Buffer.alloc(8192, 7));
  await refusedStart();

  writeFileSync(custodyPath(), good);

  const coordinator = await start();
  await coordinator.initialScanSettled;
  expect(coordinator.folder).toBe(folder);
  await coordinator.stop();
});

test('an older beta custody.db is backed up with the rows only its WAL holds, and a retry reuses the backup', async () => {
  olderBetaCustodyWithRowsOnlyInTheWal();
  const original = readFileSync(custodyPath());
  const wal = readFileSync(`${custodyPath()}-wal`);
  expect(wal.length).toBeGreaterThan(0);

  const refusal = await refusedStart();

  expect(refusal.kind).toBe('outdated');
  expect(readdirSync(refusal.backup).sort()).toEqual([
    'custody.db',
    'custody.db-wal',
    'manifest.json',
  ]);
  expect(JSON.parse(readFileSync(join(refusal.backup, 'manifest.json'), 'utf8'))).toMatchObject({
    reason: 'outdated',
    custodyVersion: 15,
  });
  expect((await refusedStart()).backup).toBe(refusal.backup);
  expect(keptBackups()).toHaveLength(1);
  expect(readFileSync(custodyPath())).toEqual(original);
  expect(readFileSync(`${custodyPath()}-wal`)).toEqual(wal);

  const copy = join(root, 'recovered');
  cpSync(refusal.backup, copy, { recursive: true });
  const recovered = new DatabaseSync(join(copy, 'custody.db'));
  try {
    expect(recovered.prepare('SELECT op_id FROM pending_op ORDER BY seq').all()).toEqual([
      { op_id: 'op-a' },
      { op_id: 'op-b' },
    ]);
  } finally {
    recovered.close();
  }
});

test('the files a read-only open leaves beside the database never cause another backup', async () => {
  olderBetaCustody();
  expect(existsSync(`${custodyPath()}-wal`)).toBe(false);

  const refusal = await refusedStart();

  expect(readFileSync(`${custodyPath()}-wal`)).toHaveLength(0);
  expect(readdirSync(refusal.backup)).not.toContain('custody.db-wal');
  rmSync(`${custodyPath()}-wal`);
  rmSync(`${custodyPath()}-shm`, { force: true });
  expect((await refusedStart()).backup).toBe(refusal.backup);
  expect(keptBackups()).toHaveLength(1);
});

test('the backup holds every other saved file of the folder, without its locks', async () => {
  writeFileSync(custodyPath(), Buffer.alloc(8192, 7));
  mkdirSync(join(stateDir, 'trash', 'one'), { recursive: true });
  writeFileSync(join(stateDir, 'trash', 'one', 'removed.md'), 'removed');
  writeFileSync(join(stateDir, 'folder-sync-binding.json'), '{}');

  const { backup } = await refusedStart();

  expect(readFileSync(join(backup, 'trash', 'one', 'removed.md'), 'utf8')).toBe('removed');
  expect(readdirSync(backup).sort()).toEqual([
    'custody.db',
    'folder-sync-binding.json',
    'manifest.json',
    'trash',
  ]);
});

test('two folders of one brain each keep and reuse their own backup', async () => {
  const other = { folder: join(root, 'other-folder'), stateDir: join(root, 'other-state') };
  mkdirSync(other.folder);
  mkdirSync(other.stateDir);
  writeFileSync(custodyPath(), Buffer.alloc(8192, 7));
  writeFileSync(join(other.stateDir, 'custody.db'), Buffer.alloc(8192, 7));

  const [first, second] = await Promise.all([refusedStart(), refusedStart(other)]);

  expect(first.backup).not.toBe(second.backup);
  expect((await refusedStart()).backup).toBe(first.backup);
  expect((await refusedStart(other)).backup).toBe(second.backup);
  expect(keptBackups()).toHaveLength(2);
});

test.each([
  ['the backups folder cannot be made', () => writeFileSync(join(root, 'home'), 'occupied')],
  ['a saved file is a link', () => symlinkSync(folder, join(stateDir, 'link'), 'junction')],
])(
  'when %s, the refusal says no backup was saved and leaves nothing behind',
  async (_why, block) => {
    const original = Buffer.alloc(8192, 7);
    writeFileSync(custodyPath(), original);
    block();

    const refusal = await start().then(
      () => expect.unreachable('folder sync started'),
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(FolderSyncBackupError);
    expect((refusal as Error).message).toMatch(
      /Folder sync is off.*couldn't back up.*Nothing was changed/,
    );
    expect((refusal as Error).message).not.toContain('kept a backup');
    expect(keptBackups()).toEqual([]);
    expect(readFileSync(custodyPath())).toEqual(original);
    rmSync(join(root, 'home'), { force: true, recursive: true });
    rmSync(join(stateDir, 'link'), { force: true });
    expect(existsSync((await refusedStart()).backup)).toBe(true);
  },
);

test('a folder another process syncs is reported as locked, without a backup', async () => {
  writeFileSync(custodyPath(), Buffer.alloc(8192, 7));
  const lock = FolderLock.acquire({ folder, stateDir });
  try {
    await expect(start()).rejects.toBeInstanceOf(FolderLockedError);
  } finally {
    lock.release();
  }
  expect(keptBackups()).toEqual([]);
});

test('a custody.db from a newer build is refused as before, without a backup', async () => {
  await healthyCustody();
  const db = new DatabaseSync(custodyPath());
  db.exec('PRAGMA user_version = 999');
  db.close();

  await expect(start()).rejects.toBeInstanceOf(CustodyTooNewError);
  expect(keptBackups()).toEqual([]);
});
