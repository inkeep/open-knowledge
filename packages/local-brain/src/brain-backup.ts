import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type BrainOpenRefusalCode, LOCAL_DIR } from '@inkeep/openknowledge-core';
import { LOCAL_BRAIN_BACKUPS_FOLDER } from '@inkeep/openknowledge-core/brain-discovery';
import {
  BACKUP_DIRECTORY_NAME,
  BackupRefusedError,
  fileDigest,
  keepVerifiedBackup,
} from '@inkeep/openknowledge-daemon';
import {
  getLogger,
  RUNTIME_VERSION,
  tracedRm,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import {
  BrainDbBusyError,
  isBusyError,
  isCapacityFailure,
} from '@inkeep/openknowledge-sqlite-storage/db/errors';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { z } from 'zod';
import { GitTransitionDuringPass } from './git-fence.ts';
import { ImportCheckError } from './import.ts';
import { InventoryChangedError } from './inventory.ts';
import { type BrainLocator, safeDirectoryUnder } from './locator.ts';
import { classifyFileFailure } from './publication-failure.ts';
import { BRAIN_DATABASE_FILE, brainBackupsDirectory, isRegularFile } from './state-root.ts';

const RECEIPT = 'rebuild.json';

const backupManifest = z.object({
  formatVersion: z.literal(1),
  brainId: z.string(),
  generation: z.string(),
  locatorFormatVersion: z.number(),
  sourceFolder: z.string(),
  timestamp: z.string(),
  appVersion: z.string(),
  schemaVersion: z.number().optional(),
  reason: z.enum(['migration-squash', 'corruption']),
});

type BackupManifest = z.infer<typeof backupManifest>;

export interface BackupSource {
  readonly stateRoot: string;
  readonly databasePath: string;
  readonly sourceFolder: string;
  readonly location: BrainLocator;
  readonly schemaVersion?: number;
  readonly reason: BackupManifest['reason'];
}

export class RebuildDeferredError extends Error {
  readonly code = 'brain-rebuild-deferred' satisfies BrainOpenRefusalCode;

  constructor(reason: string, options?: ErrorOptions) {
    super(
      `OpenKnowledge did not rebuild the brain. ${reason} Your files and the existing brain are unchanged.`,
      options,
    );
    this.name = 'RebuildDeferredError';
  }
}

export class BrainDatabaseDamagedError extends Error {
  readonly code = 'brain-database-damaged' satisfies BrainOpenRefusalCode;

  constructor(folder: string, backup: string | undefined, { cause }: { cause: unknown }) {
    super(
      backup === undefined
        ? `SQLite detected damage in the brain for ${folder}. OpenKnowledge could not save a backup. Keep the original database. Fix the following problem before reopening the folder. ${cause instanceof Error ? cause.message : String(cause)}`
        : `SQLite detected damage in the brain for ${folder}. OpenKnowledge kept a copy at ${backup}. Recovery is not guaranteed. To recover the files on disk, copy them into a new folder without its hidden .openknowledge folder and open that folder as a new brain. Version history, comments, chats, Trash and unsynced edits may be missing.`,
      { cause },
    );
    this.name = 'BrainDatabaseDamagedError';
  }
}

export function rebuildRefusal(error: unknown): RebuildDeferredError | undefined {
  if (isBusyError(error) || error instanceof BrainDbBusyError)
    return new RebuildDeferredError(
      'Another program is using the brain database. Close other copies of OpenKnowledge, then open the folder again.',
      { cause: error },
    );
  if (error instanceof InventoryChangedError || error instanceof GitTransitionDuringPass)
    return new RebuildDeferredError(
      'The folder kept changing while OpenKnowledge read it. Wait for other programs to finish writing, then open the folder again.',
      { cause: error },
    );
  if (error instanceof ImportCheckError)
    return new RebuildDeferredError(
      'Its new copy of the pages did not match the files. Open the folder again to make a new copy.',
      { cause: error },
    );
  if (
    error instanceof Error &&
    (isCapacityFailure(error) || classifyFileFailure(error) !== undefined)
  )
    return new RebuildDeferredError(
      `A file operation failed: ${error.message}. Fix this, then open the folder again.`,
      { cause: error },
    );
  return undefined;
}

async function readRecord(path: string): Promise<unknown> {
  const body = await readFile(path, 'utf8');
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function brainBackupRefusal(error: unknown): unknown {
  if (!(error instanceof BackupRefusedError)) return error;
  return new RebuildDeferredError(
    error.problem === 'special-file'
      ? `It cannot back up ${error.path}, which is a link or a special file. Move it out of the brain's storage, then open the folder again.`
      : 'Its backup did not match the original. Open the folder again to make a new one.',
  );
}

export async function preserveBrain(source: BackupSource): Promise<string> {
  const { stateRoot, databasePath, sourceFolder, location, schemaVersion, reason } = source;
  const { projectId: brainId, generation, formatVersion } = location;
  const startedAt = Date.now();
  const log = getLogger('local-brain');
  await safeDirectoryUnder(stateRoot, [LOCAL_BRAIN_BACKUPS_FOLDER, brainId], true);
  const { path: backup, reused } = await keepVerifiedBackup({
    storage: dirname(databasePath),
    directory: brainBackupsDirectory(stateRoot, brainId),
    partialName: '.partial',
    leavesOut: (name) => name === LOCAL_DIR,
    sameSource: (recorded) => {
      const { data } = backupManifest.safeParse(recorded);
      return (
        data?.brainId === brainId &&
        data.generation === generation &&
        data.sourceFolder === sourceFolder &&
        data.reason === reason
      );
    },
    manifest: (timestamp): BackupManifest => ({
      formatVersion: 1,
      brainId,
      generation,
      locatorFormatVersion: formatVersion,
      sourceFolder,
      timestamp,
      appVersion: RUNTIME_VERSION,
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
      reason,
    }),
  }).catch((error: unknown) => {
    throw brainBackupRefusal(error);
  });
  if (reused) {
    log.info(
      { outcome: 'brain-backup-reused', projectId: brainId, backup, reason },
      'The last backup of this brain already holds its current state',
    );
    return backup;
  }
  log.info(
    {
      outcome: 'brain-backup-kept',
      projectId: brainId,
      backup,
      reason,
      schemaVersion,
      durationMs: Date.now() - startedAt,
    },
    'Kept a verified backup of the brain',
  );
  return backup;
}

export async function assertSnapshotUnchanged(databasePath: string, backup: string): Promise<void> {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(databasePath + suffix, { throwIfNoEntry: false }))
      throw new RebuildDeferredError(
        'The database is still in use. Close other copies of OpenKnowledge, then open the folder again.',
      );
  }
  if ((await fileDigest(databasePath)) !== (await fileDigest(join(backup, BRAIN_DATABASE_FILE))))
    throw new RebuildDeferredError(
      'The database changed during the rebuild. Open the folder again.',
    );
}

interface RebuildScratch {
  readonly staging: string;
  readonly pending: string;
  readonly receipt: string;
}

export function rebuildScratch(databasePath: string, brainId: string): RebuildScratch {
  const storage = dirname(databasePath);
  return {
    staging: join(dirname(storage), `.rebuild-${brainId}`),
    pending: join(storage, '.rebuild.sqlite'),
    receipt: join(storage, RECEIPT),
  };
}

export async function discardUnfinishedRebuild(scratch: RebuildScratch): Promise<void> {
  for (const path of Object.values(scratch)) await tracedRm(path, { recursive: true, force: true });
}

export async function removeRebuildLeftover(path: string): Promise<void> {
  try {
    await tracedRm(path, { recursive: true, force: true });
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'rebuild-leftover-kept', path },
      'Could not remove a file the rebuild no longer needs; the next rebuild of this brain removes it',
    );
  }
}

const receipt = z.object({
  round: z.string(),
  directory: z.string().regex(BACKUP_DIRECTORY_NAME),
});

export async function verifiedRound(db: NodeBrainDb, id: string): Promise<string | undefined> {
  const { rows } = await db.query<{ verified_round: string }>(
    'SELECT verified_round FROM local_import_manifests WHERE binding_id = ? AND verified_round = inventory_round',
    [id],
  );
  return rows[0]?.verified_round;
}

export async function recordRebuild(path: string, rebuild: z.infer<typeof receipt>): Promise<void> {
  await tracedWriteFile(path, JSON.stringify(rebuild), { flag: 'wx', mode: 0o600, flush: true });
}

export async function rebuildNotice(
  db: NodeBrainDb,
  stateRoot: string,
  id: string,
): Promise<string | undefined> {
  const path = join(dirname(db.file), RECEIPT);
  if (!isRegularFile(path)) return undefined;
  const parsed = receipt.safeParse(await readRecord(path));
  if (!parsed.success) return undefined;
  const data = parsed.data;
  if (data.round !== (await verifiedRound(db, id))) return undefined;
  const backup = join(brainBackupsDirectory(stateRoot, id), data.directory);
  return isRegularFile(join(backup, BRAIN_DATABASE_FILE)) ? backup : undefined;
}
