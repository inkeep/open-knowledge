import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from './constants/openknowledge-dir.ts';
import {
  DESKTOP_PRODUCTS,
  ISOLATED_PROFILE,
  internalHomeId,
  PROTECTED_DESKTOP_PRODUCTS,
} from './constants/product.ts';
import { FOLDER_STATE_DIRNAME } from './constants/shared-home-entries.ts';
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

export function brainStateFoldersDir(home: string = homedir()): string {
  return join(
    home,
    ISOLATED_PROFILE ? DESKTOP_PRODUCTS.cloud.userHomeDirName : OPENKNOWLEDGE_DIR,
    FOLDER_STATE_DIRNAME,
  );
}

function folderStateRoot(folder: string, home: string): string | undefined {
  if (isEphemeralBrainDir(folder)) return undefined;
  const real = canonicalPath(folder);
  const realHome = canonicalPath(home);
  if (real === realHome) return undefined;
  if (real.split(sep).some((name) => internalHomeId(name))) return folder;
  for (const product of PROTECTED_DESKTOP_PRODUCTS) {
    const path = join(realHome, product.userHomeDirName);
    const managed = existsSync(path) ? canonicalPath(path) : path;
    if (real === managed || real.startsWith(managed + sep)) return folder;
  }
  const key = createHash('sha256').update(real).digest('hex').slice(0, 32);
  return join(brainStateFoldersDir(home), key);
}

export function brainStateRoot(folder: string, home: string = homedir()): string {
  return folderStateRoot(folder, home) ?? folder;
}

export function hasExternalBrainState(folder: string, home: string = homedir()): boolean {
  const state = folderStateRoot(folder, home);
  return state !== undefined && existsSync(join(state, OPENKNOWLEDGE_DIR));
}

export function brainStateFolderRecordPath(stateRoot: string): string {
  return join(stateRoot, 'folder.json');
}

export function recordBrainStateFolder(folder: string): void {
  const root = brainStateRoot(folder);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(
    brainStateFolderRecordPath(root),
    `${JSON.stringify({ folder: canonicalPath(folder) })}\n`,
  );
}

export function isFolderStateRoot(path: string, home: string = homedir()): boolean {
  const parent = canonicalPath(brainStateFoldersDir(home));
  return canonicalPath(dirname(path)) === parent || dirname(canonicalPath(path)) === parent;
}

export function folderOfBrainState(stateRoot: string): string {
  if (!isFolderStateRoot(stateRoot)) return stateRoot;
  try {
    const { folder } = JSON.parse(readFileSync(brainStateFolderRecordPath(stateRoot), 'utf8')) as {
      folder?: unknown;
    };
    return typeof folder === 'string' &&
      isAbsolute(folder) &&
      canonicalPath(brainStateRoot(folder)) === canonicalPath(stateRoot)
      ? folder
      : stateRoot;
  } catch {
    return stateRoot;
  }
}

export function brainLockDir(
  brainPath: string,
  _kind: 'folder' = 'folder',
  home: string = homedir(),
): string {
  return resolve(brainStateRoot(brainPath, home), OPENKNOWLEDGE_DIR, LOCAL_DIR);
}
