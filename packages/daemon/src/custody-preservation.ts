import { existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { tracedMkdir } from '@inkeep/openknowledge-server/fs-traced';
import { contentHash } from './content-hash.ts';
import { CustodyIntegrityError, CustodyOutdatedError, isDamagedCustody } from './custody-errors.ts';
import { isErrno } from './errno.ts';
import { messageOf } from './error-message.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import { keepVerifiedBackup, newestBackup } from './verified-backup.ts';

const CUSTODY_FILE = 'custody.db';
const CUSTODY_SIDE_FILE_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export function discardCustody(custodyPath: string): void {
  for (const suffix of CUSTODY_SIDE_FILE_SUFFIXES)
    rmSync(`${custodyPath}${suffix}`, { force: true });
  rmSync(custodyPath, { force: true });
}

export type SyncStateProblem = 'outdated' | 'damaged';

export function syncStateProblemOf(error: unknown): SyncStateProblem | null {
  if (error instanceof CustodyOutdatedError) return 'outdated';
  return isDamagedCustody(error) ? 'damaged' : null;
}

const PROBLEM_TEXT = {
  outdated: "An older beta last synced this folder, and this version can't continue from there.",
  damaged: "This folder's sync records are damaged.",
} as const satisfies Record<SyncStateProblem, string>;

export class FolderSyncStateError extends Error {
  readonly kind: SyncStateProblem;
  readonly backup: string;

  constructor(kind: SyncStateProblem, folder: string, backup: string, options: ErrorOptions) {
    super(
      `Folder sync is off for ${folder}. ${PROBLEM_TEXT[kind]} The files in the folder haven't changed. OpenKnowledge kept a backup of the sync records at ${backup}.`,
      options,
    );
    this.name = 'FolderSyncStateError';
    this.kind = kind;
    this.backup = backup;
  }
}

export class FolderSyncBackupError extends Error {
  constructor(kind: SyncStateProblem, folder: string, cause: unknown) {
    super(
      `Folder sync is off for ${folder}. ${PROBLEM_TEXT[kind]} OpenKnowledge couldn't back up the sync records: ${messageOf(cause)}. Nothing was changed. Fix this, then restart folder sync.`,
      { cause },
    );
    this.name = 'FolderSyncBackupError';
  }
}

export interface CustodySource {
  readonly folder: string;
  readonly stateDir: string;
  readonly brainId: string;
  readonly backupsRoot: string;
  readonly holdsOnlyUploads: boolean;
  readonly logger?: DaemonLogger;
}

function readCustody<T>(stateDir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(stateDir, CUSTODY_FILE), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function readableCustodyVersion(error: unknown, stateDir: string): number | undefined {
  if (error instanceof CustodyOutdatedError) return error.version;
  try {
    const version = readCustody(stateDir, (db) => db.prepare('PRAGMA user_version').get());
    return typeof version?.user_version === 'number' ? version.user_version : undefined;
  } catch {
    return undefined;
  }
}

function isTransient(stateDir: string, name: string): boolean {
  switch (name) {
    case 'locks':
    case `${CUSTODY_FILE}-shm`:
      return true;
    case `${CUSTODY_FILE}-wal`:
      return statSync(join(stateDir, name)).size === 0;
    default:
      return false;
  }
}

function backupIdentity(
  { folder, stateDir, brainId }: CustodySource,
  reason: SyncStateProblem,
): Readonly<Record<string, string | number>> {
  return {
    formatVersion: 1,
    contents: 'folder-sync-state',
    brainId,
    sourceFolder: folder,
    stateDirectory: stateDir,
    reason,
  };
}

function recordsIdentity(identity: ReturnType<typeof backupIdentity>) {
  return (manifest: unknown): boolean =>
    typeof manifest === 'object' &&
    manifest !== null &&
    Object.entries(identity).every(([key, value]) => Reflect.get(manifest, key) === value);
}

async function backUpSyncState(
  error: unknown,
  reason: SyncStateProblem,
  source: CustodySource,
): Promise<string> {
  const { stateDir, brainId, backupsRoot, holdsOnlyUploads, logger } = source;
  const custodyVersion = readableCustodyVersion(error, stateDir);
  const directory = join(backupsRoot, brainId);
  const identity = backupIdentity(source, reason);
  await tracedMkdir(directory, { recursive: true, mode: 0o700 });
  const { path, reused } = await keepVerifiedBackup({
    storage: stateDir,
    directory,
    partialName: `.partial-${contentHash(stateDir)}`,
    leavesOut: (name) => isTransient(stateDir, name),
    sameSource: recordsIdentity(identity),
    manifest: (timestamp) => ({
      ...identity,
      timestamp,
      appVersion: RUNTIME_VERSION,
      ...(custodyVersion === undefined ? {} : { custodyVersion }),
    }),
  });
  (logger ?? createDaemonLogger('custody-preservation')).warn(
    {
      outcome: reused ? 'sync-state-backup-reused' : 'sync-state-backup-kept',
      brainId,
      backup: path,
      reason,
      custodyVersion,
    },
    holdsOnlyUploads
      ? 'The upload records cannot be used; uploads start over with new ones and a verified backup is kept'
      : 'Folder sync stays off because its sync records cannot be used; a verified backup is kept',
  );
  return path;
}

export async function recheckDamagedCustody(source: CustodySource): Promise<void> {
  const { stateDir, brainId, backupsRoot } = source;
  const directory = join(backupsRoot, brainId);
  if (!existsSync(directory) || !existsSync(join(stateDir, CUSTODY_FILE))) return;
  const earlier = await newestBackup(directory, recordsIdentity(backupIdentity(source, 'damaged')));
  if (earlier === undefined) return;
  const result = readCustody(stateDir, (db) => db.prepare('PRAGMA quick_check(1)').get());
  if (result?.quick_check !== 'ok') throw new CustodyIntegrityError(String(result?.quick_check));
}

export type StartFailureOutcome =
  | { readonly kind: 'refused'; readonly error: unknown }
  | { readonly kind: 'records-discarded' };

export async function preserveAfterStartFailure(
  error: unknown,
  source: CustodySource,
): Promise<StartFailureOutcome> {
  const problem = syncStateProblemOf(error);
  if (problem === null) return { kind: 'refused', error };
  let lock: FolderLock | undefined;
  try {
    lock = FolderLock.acquire(source);
    const backup = await backUpSyncState(error, problem, source);
    if (source.holdsOnlyUploads) {
      discardCustody(join(source.stateDir, CUSTODY_FILE));
      return { kind: 'records-discarded' };
    }
    return {
      kind: 'refused',
      error: new FolderSyncStateError(problem, source.folder, backup, { cause: error }),
    };
  } catch (failure) {
    if (lock === undefined && (failure instanceof FolderLockedError || isErrno(failure, 'ENOENT')))
      return { kind: 'refused', error: failure };
    return {
      kind: 'refused',
      error: new FolderSyncBackupError(problem, source.folder, failure),
    };
  } finally {
    lock?.release();
  }
}
