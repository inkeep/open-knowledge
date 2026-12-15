import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import {
  LOCAL_BRAIN_BACKUPS_FOLDER,
  localBrainDirectory,
  localBrainsFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import { localStateRoot, localStateRootFor } from '@inkeep/openknowledge-core/server';
import { getLogger } from '@inkeep/openknowledge-server';
import { isMissingPathError } from './locator.ts';

function warnIgnored(message: string): void {
  getLogger('local-brain').warn({ outcome: 'test-state-root-ignored' }, message);
}

export function folderStateRoot(folder: string): string {
  return localStateRootFor(folder, process.env, warnIgnored);
}

export function scanStateRoot(): string {
  return localStateRoot(process.env, warnIgnored);
}

export const BRAIN_DATABASE_FILE = 'project.sqlite';

export function brainDatabasePath(stateRoot: string, brainId: string): string {
  return join(localBrainDirectory(stateRoot, brainId), BRAIN_DATABASE_FILE);
}

export function brainBackupsDirectory(stateRoot: string, brainId: string): string {
  return join(stateRoot, LOCAL_BRAIN_BACKUPS_FOLDER, brainId);
}

export function deletedBrainRecordPath(stateRoot: string, brainId: string): string {
  return join(localBrainsFolder(stateRoot), '.deleted', brainId);
}

export function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}
