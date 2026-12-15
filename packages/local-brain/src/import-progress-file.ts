import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { LOCAL_DIR, type LocalImportProgressRecord } from '@inkeep/openknowledge-core';
import { importProgressPath } from '@inkeep/openknowledge-core/brain-discovery';
import { tracedRename, tracedRm, tracedWriteFile } from '@inkeep/openknowledge-server';
import type { LocalImportProgress, LocalImportProgressListener } from './import.ts';
import { safeDirectoryUnder } from './locator.ts';

const WRITE_INTERVAL_MS = 250;

const HEARTBEAT_INTERVAL_MS = 5_000;

export interface ImportProgressFile {
  readonly report: LocalImportProgressListener;
  finish(): Promise<void>;
}

export function createImportProgressFile(
  brainDirectory: string,
  options: { readonly now?: () => number; readonly pid?: number } = {},
): ImportProgressFile {
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const path = importProgressPath(brainDirectory);
  const directory = dirname(path);
  const startedAt = now();
  let tail: Promise<void> = Promise.resolve();
  let lastWriteAt = Number.NEGATIVE_INFINITY;
  let lastPhase: LocalImportProgress['phase'] | undefined;
  let pending: LocalImportProgress | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let latest: LocalImportProgress | undefined;
  let finished = false;

  async function write(progress: LocalImportProgress): Promise<void> {
    const record: LocalImportProgressRecord = {
      formatVersion: 1,
      pid,
      phase: progress.phase,
      done: progress.done,
      total: progress.total,
      startedAt,
      updatedAt: now(),
    };
    await safeDirectoryUnder(brainDirectory, [LOCAL_DIR], true);
    const temporary = join(directory, `.import-progress-${randomUUID()}.tmp`);
    try {
      await tracedWriteFile(temporary, `${JSON.stringify(record)}\n`);
      if (!finished) await tracedRename(temporary, path);
    } finally {
      await tracedRm(temporary, { force: true });
    }
  }

  function enqueue(progress: LocalImportProgress): void {
    pending = undefined;
    lastWriteAt = now();
    lastPhase = progress.phase;
    tail = tail.then(() => write(progress)).catch(() => undefined);
  }

  return {
    report(progress) {
      if (finished) return;
      latest = progress;
      if (heartbeat === undefined) {
        heartbeat = setInterval(() => {
          if (!finished && latest && pending === undefined) enqueue(latest);
        }, HEARTBEAT_INTERVAL_MS);
        heartbeat.unref?.();
      }
      if (progress.phase !== lastPhase || now() - lastWriteAt >= WRITE_INTERVAL_MS) {
        enqueue(progress);
        return;
      }
      pending = progress;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (pending && !finished) enqueue(pending);
      }, WRITE_INTERVAL_MS);
      timer.unref?.();
    },
    async finish() {
      finished = true;
      if (latest === undefined) return;
      pending = undefined;
      if (timer !== undefined) clearTimeout(timer);
      if (heartbeat !== undefined) clearInterval(heartbeat);
      await tail;
      await tracedRm(path, { force: true });
    },
  };
}
