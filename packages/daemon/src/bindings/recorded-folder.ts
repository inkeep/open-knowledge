import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { locateRoot, readableDirectory } from '../binding-safety/binding-safety-gate.ts';
import { BindingSafetyStore } from '../binding-safety/safety-store.ts';
import { isSamePath } from '../folder-escape.ts';
import {
  decodeFsIdentity,
  type FsIdentity,
  sameFolderAnywhere,
  sameFolderAtPath,
} from '../fs-identity.ts';
import { getDaemonLogger } from '../logger.ts';

export interface RecordedRoot {
  readonly path: string;
  readonly identity: FsIdentity;
}

export function hasCustody(stateDir: string): boolean {
  return existsSync(join(stateDir, 'custody.db'));
}

export function recordedRoot(stateDir: string, workspaceId: string): RecordedRoot | null {
  const path = join(stateDir, 'custody.db');
  if (!existsSync(path)) return null;
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const stored = new BindingSafetyStore(db, workspaceId).read();
      if (!stored?.rootPath || !stored.rootIdentity) return null;
      const identity = decodeFsIdentity(stored.rootIdentity);
      return identity === null ? null : { path: stored.rootPath, identity };
    } finally {
      db.close();
    }
  } catch (error) {
    getDaemonLogger('recorded-folder').warn(
      { stateDir, err: error },
      'the saved sync state of a folder could not be read',
    );
    return null;
  }
}

export function sameOriginalFolder(
  recorded: RecordedRoot,
  found: RecordedRoot,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return isSamePath(recorded.path, found.path)
    ? sameFolderAtPath(recorded.identity, found.identity, platform)
    : sameFolderAnywhere(recorded.identity, found.identity, platform);
}

export function locateFolder(folder: string): RecordedRoot | null {
  const located = locateRoot(folder);
  if (located.kind !== 'present' || readableDirectory(located.path) !== null) return null;
  return { path: located.path, identity: located.identity };
}

export function storedPath(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

export function recordedFolderAtPath(
  folder: string,
  stateDir: string,
  workspaceId: string,
): FsIdentity | 'missing' | 'changed' | 'unknown' {
  const found = locateRoot(folder);
  if (found.kind === 'absent') {
    try {
      return lstatSync(folder, { throwIfNoEntry: false }) === undefined ? 'missing' : 'changed';
    } catch {
      return 'unknown';
    }
  }
  if (found.kind === 'not-a-directory') return 'changed';
  if (found.kind === 'unreadable') return 'unknown';
  const recorded = recordedRoot(stateDir, workspaceId);
  if (recorded === null) return 'unknown';
  if (
    !isSamePath(recorded.path, found.path) ||
    !sameFolderAtPath(recorded.identity, found.identity)
  )
    return 'changed';
  return readableDirectory(found.path) === null ? found.identity : 'unknown';
}

export function isRecordedFolder(folder: string, stateDir: string, workspaceId: string): boolean {
  return typeof recordedFolderAtPath(folder, stateDir, workspaceId) === 'object';
}
