import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { sha256Bytes } from './asset-model.ts';
import { persistBindingDisabled } from './binding-safety/retired-custody.ts';
import { CustodyTooNewError } from './custody-errors.ts';
import {
  damageTablePage,
  fixtureSql,
  writeCustody,
  writeCustodyWithRowsOnlyInTheLog,
} from './custody-fixtures.test-helper.ts';
import {
  type CloudAttachment,
  type CloudFolderRecords,
  FolderSyncBackupError,
  FolderSyncStateError,
  type ListingVersion,
  preserveAfterStartFailure,
} from './custody-preservation.ts';
import { CustodyStore, discardCustody } from './custody-store.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import { negotiatedFolderSync } from './folder-sync/negotiated.test-helper.ts';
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
    folderSync: negotiatedFolderSync(),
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
  damageTablePage(custodyPath(), 'conflict_record');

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

function cloudHolding(
  pages: ReadonlyMap<string, string>,
  {
    movesWhileChecked = 0,
    attachments = [],
  }: { movesWhileChecked?: number; attachments?: readonly CloudAttachment[] } = {},
): CloudFolderRecords {
  let version = 1;
  let moves = movesWhileChecked;
  return {
    snapshot: async () => ({
      kind: 'read',
      snapshot: {
        version: `etag-${version}` as ListingVersion,
        textDocuments: true,
        pages: [...pages.keys()].map((relPath) => ({
          relPath,
          docId: `id-${relPath}`,
          executable: false,
        })),
        attachments,
        links: [],
      },
    }),
    pageBytes: async (page) => {
      const text = pages.get(page.relPath);
      return text === undefined ? null : new TextEncoder().encode(text);
    },
    unchangedSince: async (seen) => {
      if (moves > 0) {
        moves -= 1;
        version += 1;
      }
      return seen === `etag-${version}`;
    },
  };
}

const theFolder = () => new Map([['note.md', '# Not in Cloud yet\n']]);

function unusableRecords(): unknown {
  try {
    CustodyStore.open(custodyPath(), { logger }).close();
  } catch (error) {
    return error;
  }
  throw new Error('the records opened');
}

const rebuildAgainst = (records: CloudFolderRecords, failure: unknown = unusableRecords()) =>
  preserveAfterStartFailure(failure, {
    folder,
    stateDir,
    brainId: BRAIN,
    backupsRoot,
    whenUnusable: { kind: 'rebuild-if-cloud-matches', cloud: records },
    logger,
  });

const rebuildLeftovers = () => readdirSync(stateDir).filter((name) => name.includes('rebuilt'));

function rebuiltPages(): string[] {
  const custody = CustodyStore.open(custodyPath(), { logger });
  try {
    return custody.allMappings(BRAIN).map((mapping) => mapping.relPath);
  } finally {
    custody.close();
  }
}

test('older records whose rows live only in their WAL are rebuilt from the cloud, and none of those rows reach the new records', async () => {
  olderBetaCustodyWithRowsOnlyInTheWal();

  expect(await rebuildAgainst(cloudHolding(theFolder()))).toEqual({ kind: 'records-rebuilt' });

  const [backup] = keptBackups();
  expect(readdirSync(join(backupsRoot, BRAIN, String(backup)))).toContain('custody.db-wal');
  expect(rebuiltPages()).toEqual(['note.md']);
  const rebuilt = new DatabaseSync(custodyPath(), { readOnly: true });
  try {
    expect(rebuilt.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
    expect(rebuilt.prepare('SELECT op_id FROM pending_op').all()).toEqual([]);
  } finally {
    rebuilt.close();
  }
  expect(rebuildLeftovers()).toEqual([]);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# Not in Cloud yet\n');
});

test.skipIf(process.platform === 'win32')(
  'records rebuilt from the cloud owe no send for an executable stored file whose cloud copy is not executable',
  async () => {
    olderBetaCustody();
    const tool = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x01, 0x02, 0x03]);
    mkdirSync(join(folder, 'bin'));
    writeFileSync(join(folder, 'bin/tool'), tool);
    chmodSync(join(folder, 'bin/tool'), 0o755);
    expect(statSync(join(folder, 'bin/tool')).mode & 0o111).not.toBe(0);
    const attachment = {
      relPath: 'bin/tool',
      assetId: 'asset-tool',
      sha256: sha256Bytes(tool),
      byteLength: tool.byteLength,
    };

    expect(await rebuildAgainst(cloudHolding(theFolder(), { attachments: [attachment] }))).toEqual({
      kind: 'records-rebuilt',
    });

    const custody = CustodyStore.open(custodyPath(), { logger });
    try {
      expect(custody.assets.settlements(BRAIN).map((settled) => settled.relPath)).toEqual([
        'bin/tool',
      ]);
      expect(custody.assets.uploads(BRAIN)).toEqual([]);
    } finally {
      custody.close();
    }
  },
);

test.each([
  ['moves once while it is compared, the folder is compared again and', 1, 'records-rebuilt'],
  ['keeps moving while it is compared, nothing is rebuilt and', 2, 'refused'],
] as const)('when the cloud %s the records are %s', async (_how, movesWhileChecked, expected) => {
  olderBetaCustody();
  const original = readFileSync(custodyPath());

  const outcome = await rebuildAgainst(cloudHolding(theFolder(), { movesWhileChecked }));

  expect(outcome.kind).toBe(expected);
  if (outcome.kind === 'refused') {
    expect(outcome.error).toBeInstanceOf(FolderSyncStateError);
    expect(readFileSync(custodyPath())).toEqual(original);
  } else expect(rebuiltPages()).toEqual(['note.md']);
  expect(rebuildLeftovers()).toEqual([]);
  expect(keptBackups()).toHaveLength(1);
});

test('a rebuild cut short before it replaced the records is redone on the next start, and what it left behind stays out of the backup', async () => {
  olderBetaCustody();
  expect((await rebuildAgainst(cloudHolding(theFolder(), { movesWhileChecked: 2 }))).kind).toBe(
    'refused',
  );
  writeFileSync(join(stateDir, 'custody.rebuilt.db'), Buffer.alloc(4096, 3));
  writeFileSync(join(stateDir, 'custody.rebuilt.db-wal'), Buffer.alloc(4096, 5));

  expect(await rebuildAgainst(cloudHolding(theFolder()))).toEqual({ kind: 'records-rebuilt' });

  const [backup] = keptBackups();
  expect(keptBackups()).toHaveLength(1);
  expect(readdirSync(join(backupsRoot, BRAIN, String(backup))).sort()).toEqual([
    'custody.db',
    'manifest.json',
  ]);
  expect(rebuildLeftovers()).toEqual([]);
  expect(rebuiltPages()).toEqual(['note.md']);
});

test('when what a rebuild left behind cannot be removed, folder sync still reports the backup it kept', async () => {
  olderBetaCustody();
  const original = readFileSync(custodyPath());
  mkdirSync(join(stateDir, 'custody.rebuilt.db'));
  const busy: CloudFolderRecords = {
    snapshot: async () => ({ kind: 'doubt', because: 'cloud-busy' }),
    pageBytes: async () => null,
    unchangedSince: async () => false,
  };

  const outcome = await rebuildAgainst(busy);

  const [backup] = keptBackups();
  expect(outcome).toMatchObject({
    kind: 'refused',
    error: expect.any(FolderSyncStateError),
  });
  expect(outcome).toMatchObject({ error: { backup: join(backupsRoot, BRAIN, String(backup)) } });
  expect(readFileSync(join(backupsRoot, BRAIN, String(backup), 'custody.db'))).toEqual(original);
  expect(readFileSync(custodyPath())).toEqual(original);
});

async function damagedRecordsThatStillRead(): Promise<unknown> {
  await healthyCustody();
  damageTablePage(custodyPath(), 'conflict_record');
  return (await refusedStart()).cause;
}

test('damaged records that left a log beside them are rebuilt from the cloud, and the backup keeps that log', async () => {
  const failure = await damagedRecordsThatStillRead();
  writeFileSync(`${custodyPath()}-wal`, Buffer.alloc(4096, 5));
  const log = readFileSync(`${custodyPath()}-wal`);

  expect(await rebuildAgainst(cloudHolding(theFolder()), failure)).toEqual({
    kind: 'records-rebuilt',
  });

  const withLog = keptBackups().filter((backup) =>
    existsSync(join(backupsRoot, BRAIN, backup, 'custody.db-wal')),
  );
  expect(withLog).toHaveLength(1);
  expect(readFileSync(join(backupsRoot, BRAIN, String(withLog[0]), 'custody.db-wal'))).toEqual(log);
  expect(existsSync(`${custodyPath()}-wal`)).toBe(false);
  expect(rebuiltPages()).toEqual(['note.md']);
  expect(rebuildLeftovers()).toEqual([]);
});

test('records rebuilt once are used as they are on the next start, without another backup', async () => {
  const failure = await damagedRecordsThatStillRead();
  expect(await rebuildAgainst(cloudHolding(theFolder()), failure)).toEqual({
    kind: 'records-rebuilt',
  });

  const coordinator = await start();
  await coordinator.stop();

  expect(keptBackups()).toHaveLength(1);
  expect(rebuiltPages()).toEqual(['note.md']);
});

test.each([
  ['hold folder sync off, they are kept and folder sync stays off', true, 'refused'],
  ['hold nothing, they are rebuilt from the cloud', false, 'records-rebuilt'],
] as const)('when damaged records that can still be read %s', async (_how, disabled, expected) => {
  await healthyCustody();
  if (disabled)
    expect(
      persistBindingDisabled({
        stateDir,
        serverUrl: 'http://127.0.0.1:1',
        workspaceId: BRAIN,
        principalId: null,
        cause: 'person',
      }),
    ).toBe('held');
  damageTablePage(custodyPath(), 'conflict_record');
  const failure = (await refusedStart()).cause;
  const damaged = readFileSync(custodyPath());

  const outcome = await rebuildAgainst(cloudHolding(theFolder()), failure);

  expect(outcome.kind).toBe(expected);
  if (outcome.kind === 'refused') {
    expect(outcome.error).toBeInstanceOf(FolderSyncStateError);
    expect(readFileSync(custodyPath())).toEqual(damaged);
  } else expect(rebuiltPages()).toEqual(['note.md']);
  expect(rebuildLeftovers()).toEqual([]);
});

test.each([
  ['hold folder sync off, they are kept and folder sync stays off', true, 'refused'],
  ['hold nothing, they are rebuilt from the cloud', false, 'records-rebuilt'],
] as const)(
  'when outdated records that carry a safety-hold table %s',
  async (_how, disabled, expected) => {
    await healthyCustody();
    if (disabled)
      expect(
        persistBindingDisabled({
          stateDir,
          serverUrl: 'http://127.0.0.1:1',
          workspaceId: BRAIN,
          principalId: null,
          cause: 'person',
        }),
      ).toBe('held');
    const db = new DatabaseSync(custodyPath());
    db.exec('PRAGMA user_version = 20');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    const failure = await refusedStart();
    expect(failure.kind).toBe('outdated');
    const outdated = readFileSync(custodyPath());

    const outcome = await rebuildAgainst(cloudHolding(theFolder()), failure.cause);

    expect(outcome.kind).toBe(expected);
    if (outcome.kind === 'refused') expect(readFileSync(custodyPath())).toEqual(outdated);
    else expect(rebuiltPages()).toEqual(['note.md']);
    expect(rebuildLeftovers()).toEqual([]);
  },
);

test('records so damaged that their safety holds cannot be read are kept with their log, and folder sync stays off though the folder matches the cloud', async () => {
  writeFileSync(custodyPath(), Buffer.alloc(8192, 7));
  writeFileSync(`${custodyPath()}-wal`, Buffer.alloc(4096, 5));
  const damaged = readFileSync(custodyPath());
  const log = readFileSync(`${custodyPath()}-wal`);

  const outcome = await rebuildAgainst(cloudHolding(theFolder()));

  expect(outcome).toMatchObject({ kind: 'refused', error: expect.any(FolderSyncStateError) });
  expect(readFileSync(custodyPath())).toEqual(damaged);
  expect(readFileSync(`${custodyPath()}-wal`)).toEqual(log);
  expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('# Not in Cloud yet\n');
  expect(rebuildLeftovers()).toEqual([]);
  expect(keptBackups()).toHaveLength(1);
});

test('a file name that differs from the cloud only in Unicode normalization keeps the notice', async () => {
  olderBetaCustody();
  const original = readFileSync(custodyPath());
  writeFileSync(join(folder, 'cafe\u0301.md'), '# Same text\n');

  const outcome = await rebuildAgainst(
    cloudHolding(new Map([...theFolder(), ['caf\u00e9.md', '# Same text\n']])),
  );

  expect(outcome.kind).toBe('refused');
  expect(readFileSync(custodyPath())).toEqual(original);
  expect(rebuildLeftovers()).toEqual([]);
});
