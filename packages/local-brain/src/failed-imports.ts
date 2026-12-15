import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import { FolderLock, FolderLockedError } from '@inkeep/openknowledge-daemon';
import { getLogger, tracedRename, tracedRm } from '@inkeep/openknowledge-server';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import { brainRemovalInventory } from './brain-removal-inventory.ts';
import { type FolderDatabase, findFolderDatabases } from './folder-databases.ts';
import type { RootIdentity } from './inventory.ts';
import { type BrainLocator, isBrainId, isMissingPathError } from './locator.ts';
import { importMappingPath, readImportMapping } from './mapping.ts';
import { importRecordsDirectory } from './mapping-read.ts';
import { brainDatabasePath } from './state-root.ts';

const FAILED_IMPORT_SEPARATOR = '.failed.';

function failedRecordPrefix(mappingPath: string): string {
  return `${basename(mappingPath, '.json')}${FAILED_IMPORT_SEPARATOR}`;
}

function failedRecordSuffix(brainId: string): string {
  return `${FAILED_IMPORT_SEPARATOR}${brainId}.json`;
}

export async function failedImportsForBrain(stateRoot: string, brainId: string): Promise<string[]> {
  const directory = importRecordsDirectory(stateRoot);
  try {
    const suffix = failedRecordSuffix(brainId);
    return (await readdir(directory))
      .filter((name) => name.endsWith(suffix))
      .map((name) => join(directory, name));
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

export function failedImportRecordPath(mappingPath: string, brainId: string): string {
  return join(
    dirname(mappingPath),
    `${basename(mappingPath, '.json')}${failedRecordSuffix(brainId)}`,
  );
}

export async function recordFailedImport(mappingPath: string, brainId: string): Promise<void> {
  await tracedRename(mappingPath, failedImportRecordPath(mappingPath, brainId));
  getLogger('local-brain').info(
    { outcome: 'failed-import-recorded', projectId: brainId },
    'Recorded an open whose import check failed, so the next open removes its copy and imports the folder again',
  );
}

interface FailedImportRecords {
  readonly readable: readonly { readonly path: string; readonly locator: BrainLocator }[];
  readonly unreadable: readonly string[];
}

async function failedImportRecords(
  mappingPath: string,
  ceiling: LocatorVersionCeiling,
): Promise<FailedImportRecords> {
  let names: string[];
  try {
    names = await readdir(dirname(mappingPath));
  } catch (error) {
    if (isMissingPathError(error)) return { readable: [], unreadable: [] };
    throw error;
  }
  const prefix = failedRecordPrefix(mappingPath);
  const readable: { path: string; locator: BrainLocator }[] = [];
  const unreadable: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const path = join(dirname(mappingPath), name);
    try {
      const record = await readImportMapping(path, ceiling);
      if (record !== null) readable.push({ path, locator: record });
    } catch (error) {
      const brainId = name.slice(prefix.length, -'.json'.length);
      if (isBrainId(brainId)) unreadable.push(brainId);
      getLogger('local-brain').warn(
        { err: error, outcome: 'failed-import-unreadable', path },
        'A record of a failed import check could not be read, so it is left in place, nothing is removed on its account, and the copy it names is not listed as an earlier project',
      );
    }
  }
  return { readable, unreadable };
}

type RetirementStep = 'copy-folder' | 'name-claim' | 'record';

interface RetirementFailure {
  readonly step: RetirementStep;
  readonly error: unknown;
}

type Rediscovery = 'record' | 'database';

async function removeCopy(
  stateRoot: string,
  brainId: string,
  records: readonly string[],
  rediscovery: Rediscovery,
): Promise<readonly RetirementFailure[]> {
  const inventory = brainRemovalInventory(stateRoot, brainId);
  const failures: RetirementFailure[] = [];
  const attempt = async (step: RetirementStep, removal: () => Promise<void>) => {
    if (failures.length > 0 && step !== 'name-claim') return;
    await removal().catch((error: unknown) => {
      failures.push({ step, error });
    });
  };
  const copyFolder = () =>
    tracedRm(inventory.directory, {
      recursive: true,
      force: true,
    });
  const removeRecords = async () => {
    for (const record of records) await tracedRm(record, { force: true });
  };
  if (rediscovery === 'record') await attempt('copy-folder', copyFolder);
  await attempt('name-claim', () => inventory.releaseClaims('ignore'));
  await attempt('record', removeRecords);
  if (rediscovery === 'database') await attempt('copy-folder', copyFolder);
  return failures;
}

export interface OwnedBrain {
  readonly projectId: string;
  readonly lock: FolderLock;
}

interface FailedImportRetirement {
  readonly kept: ReadonlySet<string>;
  readonly reusable: OwnedBrain | undefined;
}

async function removeFailedImport(
  stateRoot: string,
  brainId: string,
  path: string,
): Promise<boolean> {
  const failures = await removeCopy(stateRoot, brainId, [path], 'record');
  if (failures.length === 0) {
    getLogger('local-brain').info(
      { outcome: 'failed-import-removed', projectId: brainId },
      'Removed the copy left by an open whose import check failed',
    );
    return true;
  }
  const failedSteps = failures.map((failure) => failure.step);
  getLogger('local-brain').warn(
    {
      err: new AggregateError(
        failures.map((failure) => failure.error),
        `Not removed: ${failedSteps.join(', ')}`,
      ),
      failedSteps,
      outcome: 'failed-import-kept',
      projectId: brainId,
    },
    'Cleaning up after an open whose import check failed did not finish, so its record stays and the next open tries again',
  );
  return false;
}

export async function retireFailedImports(
  stateRoot: string,
  mappingPath: string,
  ceiling: LocatorVersionCeiling,
  acquire: (locator: BrainLocator) => FolderLock,
): Promise<FailedImportRetirement> {
  const { readable, unreadable } = await failedImportRecords(mappingPath, ceiling);
  const kept = new Set(unreadable);
  const copies: (OwnedBrain & { path: string })[] = [];
  let removed = 0;
  let reusable: OwnedBrain | undefined;
  try {
    for (const { locator, path } of readable)
      copies.push({ projectId: locator.projectId, path, lock: acquire(locator) });
    for (const copy of copies) {
      if (await removeFailedImport(stateRoot, copy.projectId, copy.path)) {
        removed++;
        if (removed === 1) {
          reusable = copy;
          continue;
        }
        reusable?.lock.release();
        reusable = undefined;
      } else {
        kept.add(copy.projectId);
      }
      copy.lock.release();
    }
    return { kept, reusable };
  } catch (error) {
    for (const copy of copies) copy.lock.release();
    throw error;
  }
}

interface RecordedRoot {
  readonly device: string;
  readonly inode: string;
}

async function unfinishedImportRoot(
  stateRoot: string,
  root: RootIdentity,
  projectId: string,
  nativeBinding: string | undefined,
): Promise<RecordedRoot | undefined> {
  const db = openNodeSqliteDb(brainDatabasePath(stateRoot, projectId), {
    fileMustExist: true,
    nativeBinding,
  });
  try {
    const { brainId } = await readStoredBrainNames(db);
    const bindings = (
      await db.query<{
        binding_id: string;
        brain_id: string;
        state: string;
        root_path: string;
        root_device: string | null;
        root_inode: string | null;
      }>(
        `SELECT b.binding_id, b.${brainId} AS brain_id, b.state, b.root_path, m.root_device, m.root_inode
         FROM local_projection_bindings b
         LEFT JOIN local_import_manifests m ON m.binding_id = b.binding_id`,
      )
    ).rows;
    const [binding] = bindings;
    if (
      bindings.length !== 1 ||
      binding === undefined ||
      binding.binding_id !== projectId ||
      binding.brain_id !== projectId ||
      binding.state !== 'preparing' ||
      binding.root_path !== root.path ||
      binding.root_device === null ||
      binding.root_inode === null
    )
      return undefined;
    return binding.root_device === root.device && binding.root_inode === root.inode
      ? undefined
      : { device: binding.root_device, inode: binding.root_inode };
  } finally {
    db.close();
  }
}

function takeUnservedBrain(
  stateRoot: string,
  root: RootIdentity,
  brainId: string,
): FolderLock | undefined {
  try {
    return FolderLock.acquireBrain({ folder: root.path, stateDir: stateRoot, projectId: brainId });
  } catch (error) {
    if (error instanceof FolderLockedError) return undefined;
    throw error;
  }
}

async function retireSupersededImport(
  stateRoot: string,
  root: RootIdentity,
  brainId: string,
  ceiling: LocatorVersionCeiling,
  nativeBinding: string | undefined,
): Promise<void> {
  const lock = takeUnservedBrain(stateRoot, root, brainId);
  if (lock === undefined) return;
  try {
    const recorded = await unfinishedImportRoot(stateRoot, root, brainId, nativeBinding);
    if (recorded === undefined) return;
    const mappingPath = importMappingPath(stateRoot, { path: root.path, ...recorded });
    const mapping = await readImportMapping(mappingPath, ceiling);
    const records = [
      ...(mapping?.projectId === brainId ? [mappingPath] : []),
      failedImportRecordPath(mappingPath, brainId),
    ];
    const failures = await removeCopy(stateRoot, brainId, records, 'database');
    if (failures.length === 0) {
      getLogger('local-brain').info(
        { outcome: 'superseded-import-removed', projectId: brainId },
        'Removed the unfinished first import this folder left before its identity on disk changed',
      );
      return;
    }
    const failedSteps = failures.map((failure) => failure.step);
    getLogger('local-brain').warn(
      {
        err: new AggregateError(
          failures.map((failure) => failure.error),
          `Not removed: ${failedSteps.join(', ')}`,
        ),
        failedSteps,
        outcome: 'superseded-import-kept',
        projectId: brainId,
      },
      'Removing an unfinished first import this folder left before its identity on disk changed did not finish; the next first open tries again while its database is still there',
    );
  } finally {
    lock.release();
  }
}

export async function retireSupersededImports(
  stateRoot: string,
  root: RootIdentity,
  ceiling: LocatorVersionCeiling,
  nativeBinding: string | undefined,
): Promise<void> {
  let unfinished: readonly FolderDatabase[];
  try {
    unfinished = findFolderDatabases({
      stateRoot,
      boundTo: (rootPath) => rootPath === root.path,
      states: ['preparing'],
      ...(nativeBinding === undefined ? {} : { nativeBinding }),
    }).found;
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'superseded-imports-unchecked' },
      'Could not look for unfinished first imports this folder left before its identity on disk changed, so none is removed',
    );
    return;
  }
  for (const { projectId: brainId } of unfinished) {
    try {
      await retireSupersededImport(stateRoot, root, brainId, ceiling, nativeBinding);
    } catch (error) {
      getLogger('local-brain').warn(
        { err: error, outcome: 'superseded-import-unchecked', projectId: brainId },
        'Could not check whether an unfinished first import of this folder was left before its identity on disk changed, so it is kept',
      );
    }
  }
}
