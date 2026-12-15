import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { FileLock } from '@inkeep/openknowledge-native-config';
import { tracedMkdirSync, tracedWriteFileSync } from '@inkeep/openknowledge-server';
import { contentHash } from './content-hash.ts';
import { isErrno } from './errno.ts';

interface LockRecord {
  readonly pid: number;
  readonly folder?: string;
  readonly startedAt: string;
}

export class FolderLockedError extends Error {
  readonly folder: string;
  readonly holderPid: number;
  readonly holderFolder: string | null;
  readonly lockPath: string;

  constructor(folder: string, holder: LockRecord | null, lockPath: string) {
    super(
      `Refusing to bind '${folder}': already held by another daemon ` +
        `(pid ${holder?.pid ?? 0}, since ${holder?.startedAt ?? 'unknown'}). Stop it first. Lock: ${lockPath}`,
    );
    this.name = 'FolderLockedError';
    this.folder = folder;
    this.holderPid = holder?.pid ?? 0;
    this.holderFolder = holder?.folder ?? null;
    this.lockPath = lockPath;
  }
}

export interface FolderLockConfig {
  readonly folder: string;
  readonly stateDir: string;
}

const LOCKS_SUBDIR = 'locks';

export function folderLockPath(folder: string, stateDir: string): string {
  return canonicalFolderLockPath(realpathSync(resolve(folder)), stateDir);
}

export function canonicalFolderLockPath(canonicalFolder: string, stateDir: string): string {
  return join(stateDir, LOCKS_SUBDIR, `${contentHash(canonicalFolder)}.lock`);
}

function brainLockPath(brainId: string, stateDir: string): string {
  return join(stateDir, LOCKS_SUBDIR, `project-${contentHash(brainId)}.lock`);
}

export type EveryFolderLock = { readonly release: () => void } | { readonly heldBy: string };

export type BrainLockHold = { readonly release: () => void } | { readonly heldBy: number | null };

function heldByAnotherProcess(error: unknown): boolean {
  return error instanceof Error && error.message.includes('FILE_LOCKED');
}

function lockFileNames(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.lock'));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
}

export function foldersWithRecordedLocks(stateDir: string): string[] {
  const folders: string[] = [];
  const directory = join(stateDir, LOCKS_SUBDIR);
  for (const name of lockFileNames(directory)) {
    const path = join(directory, name);
    const record = readLock(path);
    if (record?.folder !== undefined && canonicalFolderLockPath(record.folder, stateDir) === path)
      folders.push(record.folder);
  }
  return folders;
}

export class FolderLock {
  readonly #folder: string;
  readonly #lockPath: string;
  readonly #lease: FileLock;
  #released = false;

  private constructor(folder: string, lockPath: string, lease: FileLock) {
    this.#folder = folder;
    this.#lockPath = lockPath;
    this.#lease = lease;
  }

  get folder(): string {
    return this.#folder;
  }

  get lockPath(): string {
    return this.#lockPath;
  }

  assertHeldFor(folder: string): void {
    if (this.#released || this.#folder !== realpathSync(folder)) {
      throw new Error('Folder ownership is not held');
    }
  }

  static acquire(config: FolderLockConfig): FolderLock {
    const folder = realpathSync(resolve(config.folder));
    return FolderLock.#take(folder, folderLockPath(folder, config.stateDir), config.stateDir);
  }

  static acquireBrain(config: FolderLockConfig & { readonly projectId: string }): FolderLock {
    const folder = realpathSync(resolve(config.folder));
    return FolderLock.#take(
      folder,
      brainLockPath(config.projectId, config.stateDir),
      config.stateDir,
    );
  }

  static holdBrainLifecycle(config: {
    readonly projectId: string;
    readonly stateDir: string;
  }): BrainLockHold {
    const lockPath = join(
      config.stateDir,
      LOCKS_SUBDIR,
      `lifecycle-${contentHash(config.projectId)}.lock`,
    );
    return FolderLock.#holdAt(lockPath, config.stateDir);
  }

  static holdBrain(config: {
    readonly projectId: string;
    readonly stateDir: string;
  }): BrainLockHold {
    return FolderLock.#holdAt(brainLockPath(config.projectId, config.stateDir), config.stateDir);
  }

  static #holdAt(lockPath: string, stateDir: string): BrainLockHold {
    let lease: FileLock;
    try {
      lease = FolderLock.#leaseAt(lockPath, stateDir);
    } catch (error) {
      if (!heldByAnotherProcess(error)) throw error;
      return { heldBy: readLock(lockPath)?.pid ?? null };
    }
    try {
      tracedWriteFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
      );
    } catch (error) {
      lease.release();
      throw error;
    }
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        lease.release();
      },
    };
  }

  static #leaseAt(lockPath: string, stateDir: string): FileLock {
    tracedMkdirSync(join(stateDir, LOCKS_SUBDIR), {
      recursive: true,
      mode: cloudStateDirectoryMode(join(stateDir, LOCKS_SUBDIR)),
    });
    tracedWriteFileSync(lockPath, '', { flag: 'a', mode: 0o600 });
    return new FileLock(lockPath);
  }

  static #take(folder: string, lockPath: string, stateDir: string): FolderLock {
    const record: LockRecord = { pid: process.pid, folder, startedAt: new Date().toISOString() };
    const payload = JSON.stringify(record, null, 2);

    let lease: FileLock;
    try {
      lease = FolderLock.#leaseAt(lockPath, stateDir);
    } catch (error) {
      if (!heldByAnotherProcess(error)) throw error;
      throw new FolderLockedError(folder, readLock(lockPath), lockPath);
    }
    try {
      tracedWriteFileSync(lockPath, payload);
      return new FolderLock(folder, lockPath, lease);
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  static holdEvery(stateDir: string): EveryFolderLock {
    const directory = join(stateDir, LOCKS_SUBDIR);
    const leases: FileLock[] = [];
    const release = () => {
      for (const lease of leases.splice(0)) lease.release();
    };
    for (const name of lockFileNames(directory)) {
      const lockPath = join(directory, name);
      try {
        leases.push(new FileLock(lockPath));
      } catch (error) {
        release();
        if (heldByAnotherProcess(error)) return { heldBy: readLock(lockPath)?.folder ?? lockPath };
        throw new Error(
          `Could not take ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
          {
            cause: error,
          },
        );
      }
    }
    return { release };
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#lease.release();
  }
}

export interface FolderLockHolder {
  readonly pid: number;
  readonly startedAt: string;
  readonly lockPath: string;
}

export function readFolderLockHolder(folder: string, stateDir: string): FolderLockHolder | null {
  let lockPath: string;
  try {
    lockPath = folderLockPath(folder, stateDir);
  } catch {
    return null;
  }
  const record = readLock(lockPath);
  return record === null ? null : { pid: record.pid, startedAt: record.startedAt, lockPath };
}

function readLock(lockPath: string): LockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf-8'));
  } catch {
    return null;
  }
  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    typeof (parsed as { pid?: unknown }).pid === 'number' &&
    ['string', 'undefined'].includes(typeof (parsed as { folder?: unknown }).folder)
  ) {
    return parsed as LockRecord;
  }
  return null;
}
