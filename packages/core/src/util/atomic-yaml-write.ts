import { readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  readdir as nodeReaddir,
  rename as nodeRename,
  stat as nodeStat,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ATOMIC_TEMP_INFIX, atomicTempPath } from './atomic-temp-path.ts';

const STALE_TMP_AGE_MS = 30_000;
const WINDOWS_RENAME_ATTEMPTS = 8;
const WINDOWS_RENAME_DELAY_MS = 25;
const RETRIABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export interface AtomicWriteFsAdapter {
  writeFile(
    path: string,
    content: string | Uint8Array,
    opts: { encoding?: 'utf-8'; mode?: number },
  ): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink?(path: string): Promise<void>;
}

const DEFAULT_FS: AtomicWriteFsAdapter = {
  writeFile: (path, content, opts) => nodeWriteFile(path, content, opts),
  rename: (from, to) => nodeRename(from, to),
};

export interface AtomicWriteOptions {
  mode?: number;
  sweepStaleTmps?: boolean;
  fs?: AtomicWriteFsAdapter;
  beforeRename?: () => void;
}

export interface AtomicWriteSyncOptions {
  flush?: boolean;
  mode?: number;
}

// STOP: removes <target>.tmp.* siblings older than 30 s, safe only for temps that live one write-then-rename; a temp that can outlive 30 s needs its own record, not this sweep.
export async function sweepStaleAtomicTemps(absPath: string): Promise<void> {
  try {
    const parent = dirname(absPath);
    const prefix = `${basename(absPath)}${ATOMIC_TEMP_INFIX}`;
    const cutoff = Date.now() - STALE_TMP_AGE_MS;
    const entries = await nodeReaddir(parent);
    await Promise.all(
      entries.map(async (name) => {
        if (!name.startsWith(prefix)) return;
        const full = join(parent, name);
        try {
          const st = await nodeStat(full);
          if (st.mtimeMs < cutoff) await nodeUnlink(full);
        } catch {}
      }),
    );
  } catch {}
}

function sweepStaleTmpsSync(absPath: string): void {
  try {
    const parent = dirname(absPath);
    const prefix = `${basename(absPath)}${ATOMIC_TEMP_INFIX}`;
    const cutoff = Date.now() - STALE_TMP_AGE_MS;
    for (const name of readdirSync(parent)) {
      if (!name.startsWith(prefix)) continue;
      const full = join(parent, name);
      try {
        const st = statSync(full);
        if (st.mtimeMs < cutoff) unlinkSync(full);
      } catch {}
    }
  } catch {}
}

function isRetriableRenameError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    RETRIABLE_RENAME_CODES.has(error.code)
  );
}

async function writeThenRename(
  absPath: string,
  content: string | Uint8Array,
  opts: AtomicWriteOptions,
): Promise<void> {
  const isWindows = process.platform === 'win32';
  if (opts.sweepStaleTmps !== false) await sweepStaleAtomicTemps(absPath);
  const fs = opts.fs ?? DEFAULT_FS;
  const tmpPath = atomicTempPath(absPath);
  const mode = opts.mode ?? 0o644;
  try {
    await fs.writeFile(
      tmpPath,
      content,
      typeof content === 'string' ? { encoding: 'utf-8', mode } : { mode },
    );
    const beforeRename = opts.beforeRename;
    const attempts = isWindows && beforeRename === undefined ? WINDOWS_RENAME_ATTEMPTS : 1;
    beforeRename?.call(opts);
    for (let attempt = 1; ; attempt += 1) {
      try {
        await fs.rename(tmpPath, absPath);
        return;
      } catch (error) {
        if (attempt >= attempts || !isRetriableRenameError(error)) throw error;
        await delay(WINDOWS_RENAME_DELAY_MS * attempt);
      }
    }
  } catch (e) {
    try {
      if (fs.unlink) await fs.unlink(tmpPath);
      else unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
}

export async function atomicWriteFile(
  absPath: string,
  content: string,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  await writeThenRename(absPath, content, opts);
}

export async function atomicWriteBytes(
  absPath: string,
  bytes: Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  await writeThenRename(absPath, bytes, opts);
}

const renameWait = new Int32Array(new SharedArrayBuffer(4));

export function renameSyncWithRetries(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  platform: NodeJS.Platform = process.platform,
): void {
  const attempts = platform === 'win32' ? WINDOWS_RENAME_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (attempt >= attempts || !isRetriableRenameError(err)) throw err;
      Atomics.wait(renameWait, 0, 0, WINDOWS_RENAME_DELAY_MS * attempt);
    }
  }
}

export function atomicWriteFileSync(
  absPath: string,
  content: string,
  opts: AtomicWriteSyncOptions = {},
): void {
  sweepStaleTmpsSync(absPath);
  const tmpPath = atomicTempPath(absPath);
  try {
    writeFileSync(tmpPath, content, {
      encoding: 'utf-8',
      mode: opts.mode ?? 0o644,
      flush: opts.flush,
    });
    renameSyncWithRetries(tmpPath, absPath);
  } catch (e) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
}
