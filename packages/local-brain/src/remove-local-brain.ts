import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import {
  isRelativePathOutsideRoot,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import {
  brainRemovalInventory,
  type FolderRemoval,
  folderRemovalPlan,
  type LocalBrainRemovalFailurePiece,
  type RetainedBrainState,
  recordedRemovalRoot,
  removeOtherImportMappings,
} from './brain-removal-inventory.ts';
import { conversionRecordPath } from './conversion-read.ts';
import { failedImportsForBrain } from './failed-imports.ts';
import { isBrainId } from './locator.ts';
import { importRecordsDirectory } from './mapping-read.ts';

import { deletedBrainRecordPath, isRegularFile } from './state-root.ts';

export interface RemoveLocalBrainOptions {
  readonly projectId: string;
  readonly stateRoot: string;
}

export type LocalBrainRemoval =
  | { readonly kind: 'absent'; readonly retained?: readonly RetainedBrainState[] }
  | {
      readonly kind: 'failed';
      readonly piece: LocalBrainRemovalFailurePiece;
      readonly error: unknown;
      readonly folder: string | null;
    }
  | {
      readonly kind: 'removed';
      readonly retained: readonly RetainedBrainState[];
      readonly folder: string | null;
    };

async function ensureDeletionRecord(path: string): Promise<RetainedBrainState> {
  try {
    const records = dirname(path);
    await tracedMkdir(records, { recursive: true, mode: 0o700 });
    if (!lstatSync(records).isDirectory())
      throw new Error('The deletion records entry is not a directory.');
    if (!isRegularFile(path))
      await tracedWriteFile(path, '', { flag: 'wx', mode: 0o600, flush: true });
    return {
      kind: 'preserved',
      piece: 'deletion-record',
      path,
      reason: 'deleted-on-this-computer',
    };
  } catch (error) {
    return {
      kind: 'unremoved',
      piece: 'deletion-record',
      path,
      reason: 'error',
      message: String(error),
    };
  }
}

async function clearDetached(path: string, retained: RetainedBrainState[]): Promise<void> {
  try {
    await tracedRm(path, { recursive: true, force: true });
  } catch (error) {
    retained.push({
      kind: 'unremoved',
      piece: 'store-directory',
      path,
      reason: 'error',
      message: String(error),
    });
  }
}

export async function removeLocalBrain({
  projectId: brainId,
  stateRoot,
}: RemoveLocalBrainOptions): Promise<LocalBrainRemoval> {
  if (!isBrainId(brainId) || brainId.startsWith('.')) return { kind: 'absent' };
  stateRoot = resolve(stateRoot);
  const { directory, detached, releaseClaims } = brainRemovalInventory(stateRoot, brainId);
  const recordPath = deletedBrainRecordPath(stateRoot, brainId);
  const retained: RetainedBrainState[] = [];
  async function releaseRemainingClaims(): Promise<void> {
    try {
      await releaseClaims('report');
    } catch (error) {
      retained.push({
        kind: 'unremoved',
        piece: 'name-claims',
        reason: 'error',
        message: String(error),
      });
    }
  }
  let piece: LocalBrainRemovalFailurePiece = 'store-directory';
  let folder: FolderRemoval = { working: [], ties: [] };
  let recovering = false;
  let root: ReturnType<typeof recordedRemovalRoot>;
  try {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    recovering = stat === undefined;
    if (recovering) await releaseRemainingClaims();
    const source = recovering ? detached : directory;
    const entry = recovering ? lstatSync(source, { throwIfNoEntry: false }) : stat;
    if (!entry) return retained.length ? { kind: 'absent', retained } : { kind: 'absent' };
    if (!entry.isDirectory()) throw new Error('The brain store entry is not a directory.');
    if (basename(realpathSync.native(source)) !== basename(source)) return { kind: 'absent' };
    retained.push(
      { kind: 'preserved', piece: 'logs', reason: 'folder-path-only' },
      { kind: 'preserved', piece: 'device-settings', reason: 'settings-store-owned' },
      { kind: 'preserved', piece: 'agent-host', reason: 'desktop-owned' },
      { kind: 'preserved', piece: 'folder-lock', reason: 'shared-lock-file' },
      { kind: 'preserved', piece: 'brain-lock', reason: 'caller-held' },
      { kind: 'preserved', piece: 'folder', reason: 'user-owned' },
    );
    try {
      root = recordedRemovalRoot(source, brainId);
    } catch (error) {
      retained.push({
        kind: 'unremoved',
        piece: 'folder-identity',
        reason: 'error',
        message: String(error),
      });
    }
    piece = 'import-records';
    if (root) {
      retained.push({
        kind: 'preserved',
        piece: 'conversion-record',
        path: conversionRecordPath(stateRoot, root.path),
        reason: 'conversion-owned',
      });
      if (
        !isRelativePathOutsideRoot(relative(root.path, stateRoot), 'native') ||
        !isRelativePathOutsideRoot(relative(root.path, directory), 'native') ||
        !isRelativePathOutsideRoot(relative(root.path, recordPath), 'native') ||
        !isRelativePathOutsideRoot(relative(directory, root.path), 'native')
      )
        throw new Error('The brain store overlaps the folder to keep.');
    }
    if (recovering) retained.push(await ensureDeletionRecord(recordPath));
    const imports = lstatSync(importRecordsDirectory(stateRoot), { throwIfNoEntry: false });
    if (imports && !imports.isDirectory())
      throw new Error('The import records entry is not a directory.');
    if (root) {
      piece = 'folder-lock';
      folder = folderRemovalPlan(root, stateRoot, brainId, retained);
      piece = 'external-state';
      for (const path of folder.working) await tracedRm(path, { force: true });
    } else {
      retained.push({
        kind: 'unremoved',
        piece: 'folder-records',
        reason: 'folder-identity-unavailable',
      });
    }
    if (!recovering) {
      piece = 'failed-import';
      for (const path of await failedImportsForBrain(stateRoot, brainId))
        await tracedRm(path, { force: true });
      piece = 'store-directory';
      await tracedRename(directory, detached);
      retained.push(await ensureDeletionRecord(recordPath));
      await releaseRemainingClaims();
    }
    let unfinished = false;
    for (const tie of folder.ties) {
      try {
        await tracedRm(tie.path, { force: true });
      } catch (error) {
        unfinished = true;
        retained.push({ kind: 'unremoved', ...tie, reason: 'error', message: String(error) });
      }
    }
    folder.lease?.release();
    folder = { working: [], ties: [] };
    try {
      await removeOtherImportMappings(stateRoot, brainId, root, retained);
    } catch (error) {
      retained.push({
        kind: 'unremoved',
        piece: 'import-records',
        reason: 'error',
        message: String(error),
      });
    }
    if (unfinished)
      retained.push({
        kind: 'unremoved',
        piece: 'store-directory',
        path: detached,
        reason: 'pending-folder-cleanup',
      });
    else await clearDetached(detached, retained);
    return recovering
      ? { kind: 'absent', retained }
      : { kind: 'removed', retained, folder: root?.path ?? null };
  } catch (error) {
    if (recovering)
      return {
        kind: 'absent',
        retained: [
          ...retained,
          { kind: 'unremoved', piece, reason: 'error', message: String(error) },
        ],
      };
    return { kind: 'failed', piece, error, folder: root?.path ?? null };
  } finally {
    folder.lease?.release();
  }
}
