import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { openKnowledgeUserHomeDir } from '../constants/openknowledge-user-home.ts';

export const LOCAL_HOST_SANDBOX_MARKER = '.ok-test-sandbox';
export const OK_TEST_STATE_ROOT_ENV = 'OK_TEST_STATE_ROOT';

export type LocatorVersionCeiling = 2 | 3;

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function realPathAllowingMissing(path: string): string | undefined {
  const missing: string[] = [];
  let existing = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch (error) {
      if (!isMissingPathError(error)) return undefined;
      const parent = dirname(existing);
      if (parent === existing) return undefined;
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

function carriesMarker(directory: string): boolean {
  try {
    const marker = lstatSync(join(directory, LOCAL_HOST_SANDBOX_MARKER));
    return marker.isFile() && (process.getuid === undefined || marker.uid === process.getuid());
  } catch {
    return false;
  }
}

function sandboxDirectories(stateRoot: string): string[] {
  const root = realPathAllowingMissing(stateRoot);
  if (root === undefined || root === realPathAllowingMissing(openKnowledgeUserHomeDir())) return [];
  const marked: string[] = [];
  for (let directory = root; ; directory = dirname(directory)) {
    if (carriesMarker(directory)) marked.push(directory);
    if (dirname(directory) === directory) return marked;
  }
}

function contains(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

export function isInsideTestSandbox(path: string): boolean {
  return sandboxDirectories(path).length > 0;
}

export function isInsideLocalHostSandbox(stateRoot: string, folder: string): boolean {
  let realFolder: string;
  try {
    realFolder = realpathSync.native(folder);
  } catch {
    return false;
  }
  return sandboxDirectories(stateRoot).some((directory) => contains(directory, realFolder));
}

export const LOCATOR_VERSION_CEILING: LocatorVersionCeiling = 3;

export function sandboxedTestStateRoot(
  env: NodeJS.ProcessEnv,
  onIgnored?: (message: string) => void,
): string | undefined {
  const value = env[OK_TEST_STATE_ROOT_ENV];
  if (!value) return undefined;
  if (sandboxDirectories(value).length > 0) return resolve(value);
  onIgnored?.(
    `${OK_TEST_STATE_ROOT_ENV}=${value} is ignored because it is not inside a test sandbox`,
  );
  return undefined;
}

export function localStateRoot(
  env: NodeJS.ProcessEnv,
  onIgnored?: (message: string) => void,
): string {
  return sandboxedTestStateRoot(env, onIgnored) ?? openKnowledgeUserHomeDir();
}

export function localStateRootFor(
  folder: string,
  env: NodeJS.ProcessEnv,
  onIgnored?: (message: string) => void,
  defaultRoot: string = openKnowledgeUserHomeDir(),
): string {
  const value = env[OK_TEST_STATE_ROOT_ENV];
  if (!value) return defaultRoot;
  if (isInsideLocalHostSandbox(value, folder)) return resolve(value);
  onIgnored?.(
    `${OK_TEST_STATE_ROOT_ENV}=${value} is ignored for ${folder} because they do not share a test sandbox`,
  );
  return defaultRoot;
}

export type LocalHostKind = 'node-server' | 'store-backed';
