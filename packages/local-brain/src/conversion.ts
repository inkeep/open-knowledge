import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { LOCAL_BRAIN_OPEN_ERROR_CODES } from '@inkeep/openknowledge-core/brain-discovery';
import {
  LOCATOR_VERSION_CEILING,
  type LocatorVersionCeiling,
} from '@inkeep/openknowledge-core/server';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { tracedMkdir, tracedRename, tracedRm, tracedWriteFile } from '@inkeep/openknowledge-server';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  type BrainConversion,
  type BrainConversionRecord,
  type BrainConversionStatus,
  conversionOf,
  conversionRecordPath,
  conversionStatusSync,
  findRecord,
  recordsDirectory,
} from './conversion-read.ts';
import { identifyRoot, type RootIdentity } from './inventory.ts';
import {
  type BrainConversionState,
  type BrainLocator,
  locatorWithConversion,
  readBrainLocator,
  replaceBrainLocator,
} from './locator.ts';
import { brainDatabasePath, folderStateRoot, isRegularFile } from './state-root.ts';
import { refreshBrainSummary } from './write-brain-summary.ts';

export {
  type BrainConversion,
  type BrainConversionRecord,
  type BrainConversionStatus,
  conversionRecordPath,
  isConversionOf,
} from './conversion-read.ts';
export type { BrainConversionState } from './locator.ts';

export interface BrainConversionLocation {
  readonly stateRoot?: string;
}

export interface BrainConversionDatabaseAccess extends BrainConversionLocation {
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
}

export interface BrainConversionTarget {
  readonly projectUrl: string;
  readonly cloudProjectId: string;
  readonly attemptId: string;
}

export type MarkBrainConversionOptions = BrainConversionDatabaseAccess & BrainConversionTarget;

export class BrainConvertedError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.converted;
  readonly folder: string;
  readonly conversion: BrainConversion;

  constructor(folder: string, conversion: BrainConversion) {
    super(
      conversion.state === 'converted'
        ? `${folder} moved to OpenKnowledge Cloud (${conversion.projectUrl}); it no longer opens as a local brain.`
        : `${folder} is moving to OpenKnowledge Cloud (${conversion.projectUrl}); it cannot open as a local brain until the move finishes or is undone.`,
    );
    this.name = 'BrainConvertedError';
    this.folder = folder;
    this.conversion = conversion;
  }
}

function stateRootFor(root: string, location: BrainConversionLocation): string {
  return resolve(location.stateRoot ?? folderStateRoot(root));
}

export async function readBrainConversion(
  root: string,
  location: BrainConversionLocation = {},
): Promise<BrainConversionStatus | null> {
  const stateRoot = stateRootFor(root, location);
  return conversionStatusSync(root, stateRoot, LOCATOR_VERSION_CEILING);
}

export function assertBrainNotConverted(
  root: string,
  options: {
    readonly stateRoot: string;
    readonly versionCeiling: LocatorVersionCeiling;
    readonly allowConverting?: boolean;
  },
): void {
  const conversion = conversionStatusSync(root, options.stateRoot, options.versionCeiling);
  if (!conversion) return;
  if (conversion.state === 'converting' && options.allowConverting === true) return;
  throw new BrainConvertedError(conversion.root, conversion);
}

async function writeRecord(stateRoot: string, record: BrainConversionRecord): Promise<void> {
  const directory = recordsDirectory(stateRoot);
  await tracedMkdir(directory, { recursive: true, mode: 0o700 });
  const target = conversionRecordPath(stateRoot, record.root);
  const temporary = join(directory, `.record-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, `${JSON.stringify(record)}\n`, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  try {
    await tracedRename(temporary, target, async () => {
      publishFile(temporary, target, true);
    });
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

async function setBindingState(
  stateRoot: string,
  projectId: string,
  from: 'active' | 'paused',
  to: 'active' | 'paused',
  access: BrainConversionDatabaseAccess,
): Promise<void> {
  if (access.nativeBinding && access.nativeBindingRoot)
    throw new Error('Choose one native binding source');
  const databasePath = brainDatabasePath(stateRoot, projectId);
  if (!isRegularFile(databasePath)) return;
  const nativeBinding = access.nativeBindingRoot
    ? resolveCurrentNativeBinding(access.nativeBindingRoot)
    : access.nativeBinding;
  const db = openNodeSqliteDb(databasePath, { fileMustExist: true, nativeBinding });
  try {
    const { brainId } = await readStoredBrainNames(db);
    await db.transaction((tx) => {
      tx.query(
        `UPDATE local_projection_bindings SET state = ? WHERE binding_id = ? AND ${brainId} = ? AND state = ?`,
        [to, projectId, projectId, from],
      );
    });
    await refreshBrainSummary(db, projectId);
  } finally {
    db.close();
  }
}

interface ConvertibleRoot {
  readonly identity: RootIdentity;
  readonly stateRoot: string;
  readonly ceiling: LocatorVersionCeiling;
  readonly locator: BrainLocator;
}

async function convertibleRoot(
  root: string,
  location: BrainConversionLocation,
): Promise<ConvertibleRoot> {
  const identity = await identifyRoot(root);
  const stateRoot = stateRootFor(identity.path, location);
  const ceiling = LOCATOR_VERSION_CEILING;
  const locator = await readBrainLocator(identity, ceiling);
  if (!locator) throw new Error(`${identity.path} is not an imported local brain`);
  return { identity, stateRoot, ceiling, locator };
}

async function markBrainConversion(
  root: string,
  state: BrainConversionState,
  options: MarkBrainConversionOptions,
): Promise<BrainConversionRecord> {
  for (const [field, value] of [
    ['projectUrl', options.projectUrl],
    ['cloudProjectId', options.cloudProjectId],
    ['attemptId', options.attemptId],
  ] as const)
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096)
      throw new Error(`A conversion needs a ${field}`);
  const target = await convertibleRoot(root, options);
  const { stateRoot } = target;
  const existing = findRecord(
    stateRoot,
    {
      path: target.identity.path,
      device: target.identity.device,
      inode: target.identity.inode,
    },
    target.locator.projectId,
  );
  if (existing?.record.state === 'converted' && state === 'converting')
    throw new BrainConvertedError(target.identity.path, conversionOf(existing.record));
  const record: BrainConversionRecord = {
    version: 1,
    state,
    projectUrl: options.projectUrl,
    cloudProjectId: options.cloudProjectId,
    attemptId: options.attemptId,
    at: new Date().toISOString(),
    root: target.identity.path,
    device: target.identity.device,
    inode: target.identity.inode,
    localProjectId: target.locator.projectId,
  };
  const lock =
    state === 'converted'
      ? FolderLock.acquire({ folder: target.identity.path, stateDir: stateRoot })
      : undefined;
  try {
    await writeRecord(stateRoot, record);
    if (existing && existing.path !== conversionRecordPath(stateRoot, record.root))
      await tracedRm(existing.path, { force: true });
    await replaceBrainLocator(
      target.identity,
      locatorWithConversion(target.locator, conversionOf(record)),
      target.ceiling,
    );
    if (state === 'converted')
      await setBindingState(stateRoot, target.locator.projectId, 'active', 'paused', options);
  } finally {
    lock?.release();
  }
  return record;
}

export function markBrainConverting(
  root: string,
  options: MarkBrainConversionOptions,
): Promise<BrainConversionRecord> {
  return markBrainConversion(root, 'converting', options);
}

export function markBrainConverted(
  root: string,
  options: MarkBrainConversionOptions,
): Promise<BrainConversionRecord> {
  return markBrainConversion(root, 'converted', options);
}

export async function clearBrainConversion(
  root: string,
  options: BrainConversionDatabaseAccess = {},
): Promise<void> {
  const target = await convertibleRoot(root, options);
  const { stateRoot } = target;
  const lock = FolderLock.acquire({ folder: target.identity.path, stateDir: stateRoot });
  try {
    await setBindingState(stateRoot, target.locator.projectId, 'paused', 'active', options);
    await replaceBrainLocator(
      target.identity,
      locatorWithConversion(target.locator, null),
      target.ceiling,
    );
    const found = findRecord(
      stateRoot,
      {
        path: target.identity.path,
        device: target.identity.device,
        inode: target.identity.inode,
      },
      target.locator.projectId,
    );
    if (found) await tracedRm(found.path, { force: true });
  } finally {
    lock.release();
  }
}
