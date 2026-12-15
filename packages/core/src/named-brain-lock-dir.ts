import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from './constants/openknowledge-dir.ts';
import {
  cloudStateDirectoryMode,
  openKnowledgeUserHomeDir,
} from './constants/openknowledge-user-home.ts';
import { resolveDesktopProductName } from './constants/product.ts';
import { atomicWriteFileSync } from './util/atomic-yaml-write.ts';

export const NAMED_BRAIN_PRINCIPAL_FILE = 'principal.json';
export const EPHEMERAL_BRAIN_DIR_PREFIX = 'ok-ephemeral-';

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function isEphemeralBrainDir(dir: string): boolean {
  return (
    basename(dir).startsWith(EPHEMERAL_BRAIN_DIR_PREFIX) &&
    canonicalPath(dirname(dir)) === canonicalPath(tmpdir())
  );
}

export function brainStateRoot(folder: string, home: string = homedir()): string {
  if (resolveDesktopProductName() !== 'cloud') return folder;
  if (isEphemeralBrainDir(folder)) return folder;
  const userHome = openKnowledgeUserHomeDir(home);
  const real = canonicalPath(folder);
  if (real === canonicalPath(home)) return folder;
  if (real === canonicalPath(userHome) || real.startsWith(canonicalPath(userHome) + sep)) {
    return folder;
  }
  const key = createHash('sha256').update(real).digest('hex').slice(0, 32);
  return join(userHome, 'folders', key);
}

export function brainStateIsExternal(folder: string, home: string = homedir()): boolean {
  if (resolveDesktopProductName() !== 'cloud') return false;
  if (brainStateRoot(folder, home) !== folder) return true;
  const folders = canonicalPath(join(openKnowledgeUserHomeDir(home), 'folders'));
  return canonicalPath(folder).startsWith(folders + sep);
}

export function hasExternalBrainState(folder: string): boolean {
  return (
    brainStateIsExternal(folder) && existsSync(join(brainStateRoot(folder), OPENKNOWLEDGE_DIR))
  );
}

export function brainStateFolderRecordPath(stateRoot: string): string {
  return join(stateRoot, 'folder.json');
}

export function recordBrainStateFolder(folder: string): void {
  const root = brainStateRoot(folder);
  mkdirSync(root, { recursive: true, mode: cloudStateDirectoryMode(root) });
  atomicWriteFileSync(
    brainStateFolderRecordPath(root),
    `${JSON.stringify({ folder: canonicalPath(folder) })}\n`,
  );
}

export function folderOfBrainState(stateRoot: string): string {
  if (!brainStateIsExternal(stateRoot)) return stateRoot;
  try {
    const { folder } = JSON.parse(readFileSync(brainStateFolderRecordPath(stateRoot), 'utf8')) as {
      folder?: unknown;
    };
    return typeof folder === 'string' ? folder : stateRoot;
  } catch {
    return stateRoot;
  }
}

export function brainLockDir(brainPath: string, _kind: 'folder' = 'folder'): string {
  return resolve(brainStateRoot(brainPath), OPENKNOWLEDGE_DIR, LOCAL_DIR);
}
