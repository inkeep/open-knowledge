import { AsyncLocalStorage } from 'node:async_hooks';
import type { DocumentPath } from '@inkeep/openknowledge-core';
import { getLogger } from '@inkeep/openknowledge-server/runtime-logger';
import type { ArchivePrefixDelete } from '@inkeep/openknowledge-sqlite-storage/archive/archive';
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { removedPageEntryName } from '@inkeep/openknowledge-sqlite-storage/doclog/cleanup';
import {
  type CleanupPassRun,
  runCleanupPass,
  type StoredFileDelete,
} from '@inkeep/openknowledge-sqlite-storage/doclog/cleanup-pass';
import { LOCAL_ERASE_GATE } from '@inkeep/openknowledge-sqlite-storage/local-projection/erase-gate';
import { failureOf } from './byte-journal.ts';

const log = getLogger('local-brain:erase');

export const LOCAL_ERASE_STEP_EVENT = 'local-erase.step';

export const LOCAL_ERASE_FAILED_EVENT = 'local-erase.failed';

export const LOCAL_ERASE_HELD_EVENT = 'local-erase.held';

export const HELD_WARN_MS = 60 * 60 * 1000;

const UNSETTLED_RETRY_MS = 30_000;

const LONGEST_WAIT_MS = 24 * 60 * 60 * 1000;

const LOCAL_NO_ARCHIVE: ArchivePrefixDelete = {
  deletePrefix: async () => ({ ok: true, deleted: 0, more: false }),
};

const LOCAL_NO_STORED_FILES: StoredFileDelete = {
  deleteStoredFile: async () => ({ ok: true }),
};

export interface LocalEraseHooks {
  readonly afterErase?: (run: CleanupPassRun) => void | Promise<void>;
  readonly afterLocalSql?: (docId: string) => void | Promise<void>;
}

export interface LocalEraseRunnerOptions extends LocalEraseHooks {
  readonly db: ProjectDb;
  readonly projectId: string;
  readonly leaseKey: string;
  readonly removedDocs?: { forget(path: DocumentPath): void };
  readonly reconcileBytes?: () => Promise<void>;
  readonly now?: () => number;
  readonly unsettledRetryMs?: number;
}

function erasedSomething(run: CleanupPassRun): boolean {
  return run.outcome === 'entries' || (run.outcome === 'ran' && run.run.outcome === 'erased');
}

export class LocalEraseRunner {
  readonly #options: LocalEraseRunnerOptions;
  readonly #now: () => number;
  readonly #inOwnContext = AsyncLocalStorage.snapshot();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #retryAt: number | undefined;
  #warnedDueAt: number | undefined;
  #cycling: Promise<void> | undefined;
  #again = false;
  #started = false;
  #closed = false;

  constructor(options: LocalEraseRunnerOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => options.db.now());
  }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.wake();
  }

  wake(): void {
    if (!this.#started || this.#closed) return;
    if (this.#cycling !== undefined) {
      this.#again = true;
      return;
    }
    if (this.#retryAt !== undefined && this.#now() < this.#retryAt) return;
    this.#cycling = this.#inOwnContext(() => this.#drain()).finally(() => {
      this.#cycling = undefined;
    });
  }

  idle(): Promise<void> {
    return this.#cycling ?? Promise.resolve();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearTimer();
    await this.#cycling;
  }

  async #drain(): Promise<void> {
    do {
      this.#again = false;
      try {
        await this.#cycle();
        this.#retryAt = undefined;
      } catch (error) {
        log.error(
          { event: LOCAL_ERASE_FAILED_EVENT, ...failureOf(error) },
          'the local erase failed, so it tries again later',
        );
        const failedAt = this.#now();
        this.#arm(failedAt, failedAt);
        this.#retryAt = failedAt + this.#retryDelay();
        return;
      }
    } while (this.#again && !this.#closed);
  }

  async #cycle(): Promise<void> {
    while (!this.#closed) {
      const at = this.#now();
      const pass = await runCleanupPass({
        db: this.#options.db,
        archive: LOCAL_NO_ARCHIVE,
        files: LOCAL_NO_STORED_FILES,
        brainId: this.#options.projectId,
        leaseKey: this.#options.leaseKey,
        now: this.#now,
        onStep: async (step, job) => {
          if (step === 'started') await this.#localStep(job.docId);
        },
        eraseGate: LOCAL_ERASE_GATE,
        recordsErasedItems: false,
      });
      if (erasedSomething(pass.run)) {
        await this.#options.afterErase?.(pass.run);
        await this.#options.reconcileBytes?.();
      }
      if (
        pass.run.outcome === 'idle' ||
        pass.run.outcome === 'backed-off' ||
        pass.run.outcome === 'gave-up'
      ) {
        this.#arm(pass.dueAt, at);
        return;
      }
    }
  }

  async #localStep(docId: string): Promise<void> {
    const removedPath = await this.#options.db.transaction((tx) => removedPageEntryName(tx, docId));
    log.info(
      { event: LOCAL_ERASE_STEP_EVENT, docId },
      'the erase started on a deleted page whose local folder records it removes with the page',
    );
    await this.#options.afterLocalSql?.(docId);
    if (removedPath !== undefined) this.#options.removedDocs?.forget(removedPath);
  }

  #arm(dueAt: number | null, at: number): void {
    this.#clearTimer();
    if (dueAt === null || this.#closed) return;
    if (dueAt <= at) this.#warnIfHeldLong(dueAt, at);
    const delay = dueAt <= at ? this.#retryDelay() : Math.min(dueAt - at, LONGEST_WAIT_MS);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#retryAt = undefined;
      this.wake();
    }, delay);
    this.#timer.unref?.();
  }

  #retryDelay(): number {
    return this.#options.unsettledRetryMs ?? UNSETTLED_RETRY_MS;
  }

  #warnIfHeldLong(dueAt: number, at: number): void {
    const overdueMs = at - dueAt;
    if (overdueMs < HELD_WARN_MS || dueAt === this.#warnedDueAt) return;
    this.#warnedDueAt = dueAt;
    log.warn(
      { event: LOCAL_ERASE_HELD_EVENT, overdueMs },
      'the local erase has held due work past the warning threshold because its delete has not settled',
    );
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
