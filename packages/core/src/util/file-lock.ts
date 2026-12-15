import { closeSync, openSync, statSync, unlinkSync } from 'node:fs';
import { sleep } from '../utils/sleep.ts';

export interface WithFileLockOptions {
  timeoutMs?: number;
  retryIntervalMs?: number;
  staleThresholdMs?: number;
  onWarn?: (message: string, context: Record<string, unknown>) => void;
}

export const FILE_LOCK_TIMEOUT_CODE = 'LOCK_TIMEOUT';

export const FILE_LOCK_DEFAULT_TIMEOUT_MS = 5_000;

export class FileLockTimeoutError extends Error {
  readonly code = FILE_LOCK_TIMEOUT_CODE;
  readonly lockPath: string;
  readonly timeoutMs: number;
  constructor(lockPath: string, timeoutMs: number) {
    super(`Could not acquire file lock at ${lockPath} within ${timeoutMs}ms`);
    this.name = 'FileLockTimeoutError';
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: WithFileLockOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? FILE_LOCK_DEFAULT_TIMEOUT_MS;
  const retryIntervalMs = opts.retryIntervalMs ?? 25;
  const staleThresholdMs = opts.staleThresholdMs ?? timeoutMs * 2;
  const deadline = Date.now() + timeoutMs;
  let firstAttempt = true;

  while (true) {
    if (!firstAttempt && Date.now() >= deadline) {
      throw new FileLockTimeoutError(lockPath, timeoutMs);
    }
    firstAttempt = false;
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      let ageMs: number | undefined;
      try {
        const st = statSync(lockPath);
        ageMs = Date.now() - st.mtimeMs;
      } catch {
        continue;
      }

      let cleared = false;
      if (ageMs > staleThresholdMs) {
        opts.onWarn?.('cleared stale file lock', {
          lockPath,
          ageMs,
          staleThresholdMs,
        });
        try {
          unlinkSync(lockPath);
          cleared = true;
        } catch {}
      }

      if (cleared) continue;
      if (Date.now() >= deadline) {
        throw new FileLockTimeoutError(lockPath, timeoutMs);
      }
      await sleep(retryIntervalMs);
      continue;
    }

    try {
      return await fn();
    } finally {
      try {
        closeSync(fd);
      } catch {}
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
}

function sleepSyncBusy(ms: number): void {
  const target = Date.now() + ms;
  while (Date.now() < target) {}
}

export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts: WithFileLockOptions = {},
): T {
  const timeoutMs = opts.timeoutMs ?? FILE_LOCK_DEFAULT_TIMEOUT_MS;
  const retryIntervalMs = opts.retryIntervalMs ?? 25;
  const staleThresholdMs = opts.staleThresholdMs ?? timeoutMs * 2;
  const deadline = Date.now() + timeoutMs;
  let firstAttempt = true;

  while (true) {
    if (!firstAttempt && Date.now() >= deadline) {
      throw new FileLockTimeoutError(lockPath, timeoutMs);
    }
    firstAttempt = false;
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      let ageMs: number | undefined;
      try {
        const st = statSync(lockPath);
        ageMs = Date.now() - st.mtimeMs;
      } catch {
        continue;
      }

      let cleared = false;
      if (ageMs > staleThresholdMs) {
        opts.onWarn?.('cleared stale file lock', {
          lockPath,
          ageMs,
          staleThresholdMs,
        });
        try {
          unlinkSync(lockPath);
          cleared = true;
        } catch {}
      }

      if (cleared) continue;
      if (Date.now() >= deadline) {
        throw new FileLockTimeoutError(lockPath, timeoutMs);
      }
      sleepSyncBusy(retryIntervalMs);
      continue;
    }

    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {}
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
}
