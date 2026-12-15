import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OPENKNOWLEDGE_DIR, SERVER_CRASH_LOG, SERVER_EXIT_LOG } from '@inkeep/openknowledge-core';
import {
  brainLockDir,
  brainSettingsCopyPath,
  brainStateFolderRecordPath,
  brainStateRoot,
  folderOfBrainState,
  localBrainDirectory,
  NAMED_BRAIN_PRINCIPAL_FILE,
} from '@inkeep/openknowledge-core/brain-discovery';
import { LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import { canonicalFolderLockPath, foldersWithRecordedLocks } from '@inkeep/openknowledge-daemon';
import { FileLock } from '@inkeep/openknowledge-native-config';
import {
  lockFilePath,
  readProcessLockDetailed,
  readStateManifest,
  retireSecretPath,
  STATE_MANIFEST_FILENAME,
  shutdownReceiptPath,
  tracedRm,
} from '@inkeep/openknowledge-server';
import { releaseLocalAliases } from './brain-metadata.ts';
import { readBrainSummary } from './brain-summary.ts';
import type { RootIdentity } from './inventory.ts';
import { brainLocatorPath, isMissingPathError } from './locator.ts';
import { importMappingPath, readImportMappingSync } from './mapping.ts';
import { otherImportMappings } from './mapping-read.ts';
import { BRAIN_DATABASE_FILE } from './state-root.ts';

export type LocalBrainRemovalFailurePiece =
  | 'store-directory'
  | 'import-records'
  | 'folder-lock'
  | 'external-state'
  | 'failed-import'
  | 'name-claims';

export type RetainedBrainState = { readonly path?: string } & (
  | {
      readonly kind: 'preserved';
      readonly piece:
        | 'logs'
        | 'device-settings'
        | 'agent-host'
        | 'folder-lock'
        | 'brain-lock'
        | 'folder'
        | 'conversion-record'
        | 'local-principal';
      readonly reason:
        | 'folder-path-only'
        | 'settings-store-owned'
        | 'desktop-owned'
        | 'shared-lock-file'
        | 'caller-held'
        | 'user-owned'
        | 'conversion-owned'
        | 'personal-identity';
    }
  | {
      readonly kind: 'preserved';
      readonly piece: 'deletion-record';
      readonly reason: 'deleted-on-this-computer';
    }
  | {
      readonly kind: 'unremoved';
      readonly piece: 'external-state' | 'folder-records' | 'import-mapping' | 'store-directory';
      readonly reason:
        | 'recorded-path-redirected'
        | 'another-brain'
        | 'owner-unknown'
        | 'shared-or-unreadable-manifest'
        | 'server-ownership-unconfirmed'
        | 'ownership-unestablished'
        | 'folder-lock-unavailable'
        | 'folder-identity-unavailable'
        | 'pending-folder-cleanup';
    }
  | {
      readonly kind: 'unremoved';
      readonly piece:
        | LocalBrainRemovalFailurePiece
        | 'deletion-record'
        | 'folder-identity'
        | 'folder-marker'
        | 'folder-records'
        | 'import-mapping';
      readonly reason: 'error';
      readonly message: string;
    }
);

export type LocalBrainRemovalPiece = RetainedBrainState['piece'];

export function brainRemovalInventory(stateRoot: string, brainId: string) {
  const directory = localBrainDirectory(stateRoot, brainId);
  return {
    directory,
    releaseClaims: (unreadable: 'ignore' | 'report') =>
      releaseLocalAliases(dirname(directory), brainId, unreadable),
    detached: join(stateRoot, `.removed-${brainId}`),
  };
}

export function recordedRemovalRoot(directory: string, brainId: string) {
  const summary = readBrainSummary(directory);
  if (summary?.brainId === brainId && isAbsolute(summary.rootPath))
    return { path: summary.rootPath, ...summary.rootIdentity };
  const database = join(directory, BRAIN_DATABASE_FILE);
  if (!lstatSync(database, { throwIfNoEntry: false })?.isFile()) return undefined;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db
      .prepare(
        'SELECT b.root_path, m.root_device, m.root_inode FROM local_projection_bindings b JOIN local_import_manifests m USING(binding_id) WHERE b.brain_id = ? AND b.binding_id = ?',
      )
      .get(brainId, brainId);
    if (
      row &&
      typeof row.root_path === 'string' &&
      isAbsolute(row.root_path) &&
      typeof row.root_device === 'string' &&
      typeof row.root_inode === 'string'
    )
      return { path: row.root_path, device: row.root_device, inode: row.root_inode };
    return undefined;
  } finally {
    db.close();
  }
}

function externalRemovalFiles(folder: string, brainId: string, retained: RetainedBrainState[]) {
  const root = brainStateRoot(folder);
  if (root === folder) return undefined;
  const local = brainLockDir(folder);
  retained.push({
    kind: 'preserved',
    piece: 'local-principal',
    path: join(local, NAMED_BRAIN_PRINCIPAL_FILE),
    reason: 'personal-identity',
  });
  try {
    if (realpathSync.native(folder) !== folder) {
      retained.push({
        kind: 'unremoved',
        piece: 'external-state',
        reason: 'recorded-path-redirected',
      });
      return undefined;
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
  for (const path of [root, join(root, OPENKNOWLEDGE_DIR), local]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return undefined;
    if (!entry.isDirectory())
      throw new Error('The external brain state is not at its recorded location.');
  }
  const marker = brainLocatorPath(folder);
  const owner = readImportMappingSync(marker, LOCATOR_VERSION_CEILING);
  if (owner?.projectId !== brainId) {
    retained.push({
      kind: 'unremoved',
      piece: 'external-state',
      path: root,
      reason: owner ? 'another-brain' : 'owner-unknown',
    });
    return undefined;
  }
  const manifest = readStateManifest(local);
  if (manifest.status === 'present' && 'convergedProjects' in manifest.manifest) {
    const brains = manifest.manifest.convergedProjects;
    if (
      !brains ||
      typeof brains !== 'object' ||
      Object.values(brains).some(
        (value: unknown) =>
          !value ||
          typeof value !== 'object' ||
          !('projectId' in value) ||
          value.projectId !== brainId,
      )
    ) {
      retained.push({
        kind: 'unremoved',
        piece: 'external-state',
        path: root,
        reason: 'shared-or-unreadable-manifest',
      });
      return undefined;
    }
  }
  const lock = readProcessLockDetailed({ lockName: 'server', lockDir: local });
  if (
    lock.status === 'live' ||
    lock.status === 'incompatible' ||
    (lock.status === 'stale' && lock.lock.brainId !== brainId)
  ) {
    retained.push({
      kind: 'unremoved',
      piece: 'external-state',
      path: root,
      reason: 'server-ownership-unconfirmed',
    });
    return undefined;
  }
  const working = [
    ...(folderOfBrainState(root) === folder ? [brainStateFolderRecordPath(root)] : []),
    brainSettingsCopyPath(folder),
    join(local, STATE_MANIFEST_FILENAME),
    join(local, SERVER_EXIT_LOG),
    join(local, SERVER_CRASH_LOG),
    shutdownReceiptPath(local),
    retireSecretPath(local),
    lockFilePath(local, 'server'),
  ];
  const config = join(root, OPENKNOWLEDGE_DIR);
  const known = new Set([
    marker,
    ...working,
    config,
    local,
    join(local, NAMED_BRAIN_PRINCIPAL_FILE),
  ]);
  for (const directory of [root, config, local]) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (!known.has(path))
        retained.push({
          kind: 'unremoved',
          piece: 'external-state',
          path,
          reason: 'ownership-unestablished',
        });
    }
  }
  return { marker, working };
}

interface RemovalFile {
  readonly piece: 'import-mapping' | 'folder-marker';
  readonly path: string;
}

export interface FolderRemoval {
  readonly working: readonly string[];
  readonly ties: readonly RemovalFile[];
  readonly lease?: FileLock;
}

export function folderRemovalPlan(
  root: RootIdentity,
  stateRoot: string,
  brainId: string,
  retained: RetainedBrainState[],
): FolderRemoval {
  const mapping = importMappingPath(stateRoot, root);
  const keepOtherBrain = () => {
    retained.push({
      kind: 'unremoved',
      piece: 'import-mapping',
      path: mapping,
      reason: 'another-brain',
    });
    const external = brainStateRoot(root.path);
    if (external !== root.path)
      retained.push({
        kind: 'unremoved',
        piece: 'external-state',
        path: external,
        reason: 'another-brain',
      });
    return { working: [], ties: [] };
  };
  const readOwner = () => readImportMappingSync(mapping, LOCATOR_VERSION_CEILING)?.projectId;
  let lease: FileLock | undefined;
  try {
    const first = readOwner();
    if (first !== undefined && first !== brainId) return keepOtherBrain();
    const lockPath = canonicalFolderLockPath(root.path, stateRoot);
    if (!lstatSync(lockPath, { throwIfNoEntry: false })?.isFile()) {
      retained.push({
        kind: 'unremoved',
        piece: 'folder-records',
        path: root.path,
        reason: 'folder-lock-unavailable',
      });
      return { working: [], ties: [] };
    }
    lease = new FileLock(lockPath);
    const owner = readOwner();
    if (owner !== undefined && owner !== brainId) {
      lease.release();
      return keepOtherBrain();
    }
    const ties: RemovalFile[] =
      owner === brainId ? [{ piece: 'import-mapping', path: mapping }] : [];
    let external: ReturnType<typeof externalRemovalFiles>;
    try {
      external = externalRemovalFiles(root.path, brainId, retained);
    } catch (error) {
      retained.push({
        kind: 'unremoved',
        piece: 'external-state',
        path: root.path,
        reason: 'error',
        message: String(error),
      });
    }
    if (external) ties.push({ piece: 'folder-marker', path: external.marker });
    return { working: external?.working ?? [], ties, lease };
  } catch (error) {
    lease?.release();
    if (error instanceof Error && error.message.includes('FILE_LOCKED')) throw error;
    retained.push({
      kind: 'unremoved',
      piece: 'folder-records',
      path: root.path,
      reason: 'error',
      message: String(error),
    });
    return { working: [], ties: [] };
  }
}

export async function removeOtherImportMappings(
  stateRoot: string,
  brainId: string,
  current: RootIdentity | undefined,
  retained: RetainedBrainState[],
): Promise<void> {
  const currentMapping = current && importMappingPath(stateRoot, current);
  const records = otherImportMappings(stateRoot, brainId, currentMapping);
  if (!records.length) return;
  const foldersByMapping = new Map<string, string>();
  if (current) {
    for (const folder of foldersWithRecordedLocks(stateRoot)) {
      foldersByMapping.set(importMappingPath(stateRoot, { ...current, path: folder }), folder);
    }
  }
  for (const record of records) {
    const folder = foldersByMapping.get(record.path);
    if (record.errorMessage !== undefined) {
      retained.push({
        kind: 'unremoved',
        piece: 'import-mapping',
        path: record.path,
        reason: 'error',
        message: record.errorMessage,
      });
      continue;
    }
    if (folder === undefined) {
      retained.push({
        kind: 'unremoved',
        piece: 'import-mapping',
        path: record.path,
        reason: 'folder-identity-unavailable',
      });
      continue;
    }
    let lease: FileLock | undefined;
    try {
      lease = new FileLock(canonicalFolderLockPath(folder, stateRoot));
      if (readImportMappingSync(record.path, LOCATOR_VERSION_CEILING)?.projectId === brainId)
        await tracedRm(record.path, { force: true });
    } catch (error) {
      retained.push({
        kind: 'unremoved',
        piece: 'import-mapping',
        path: record.path,
        reason: 'error',
        message: String(error),
      });
    } finally {
      lease?.release();
    }
  }
}
