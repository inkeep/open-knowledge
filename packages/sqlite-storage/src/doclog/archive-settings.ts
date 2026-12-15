export interface SealThresholds {
  readonly pendingBytes: number;
  readonly idleMs: number;
  readonly idleMinBytes: number;
  readonly maxWaitMs: number;
}

export const DEFAULT_SEAL_THRESHOLDS: SealThresholds = Object.freeze({
  pendingBytes: 1024 * 1024,
  idleMs: 60_000,
  idleMinBytes: 64 * 1024,
  maxWaitMs: 24 * 60 * 60 * 1000,
});

export interface ArchiveBackoffSettings {
  readonly initialMs: number;
  readonly maxMs: number;
}

export const DEFAULT_ARCHIVE_BACKOFF: ArchiveBackoffSettings = Object.freeze({
  initialMs: 30_000,
  maxMs: 15 * 60_000,
});

export interface ArchiveBackoff {
  readonly failures: number;
  readonly retryAt: number;
}

export const DEFAULT_ARCHIVED_READS_IN_FLIGHT = 2;

export const ARCHIVED_READ_FETCHES_IN_FLIGHT = 3;

export const DEFAULT_ARCHIVED_READ_BUDGET_MS = 120_000;
