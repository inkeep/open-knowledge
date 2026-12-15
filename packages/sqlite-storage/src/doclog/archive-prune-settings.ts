import type { ArchiveWriterSettings } from './archive-writer.ts';
import { DEFAULT_HISTORY_WINDOW, type HistoryWindowSettings } from './history-window.ts';

export interface ArchivePruneSettings {
  readonly inFlight: number;
  readonly maxUnfinishedStarts: number;
  readonly window: HistoryWindowSettings;
  readonly writer?: ArchiveWriterSettings;
}

export const DEFAULT_ARCHIVE_PRUNE_SETTINGS: ArchivePruneSettings = Object.freeze({
  inFlight: 3,
  maxUnfinishedStarts: 3,
  window: DEFAULT_HISTORY_WINDOW,
});

export interface ArchivePrunePassSettings {
  readonly budgetBytes: number;
  readonly reportIntervalMs: number;
  readonly scanLimit: number;
  readonly prune: ArchivePruneSettings;
}

export const DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS: ArchivePrunePassSettings = Object.freeze({
  budgetBytes: 2 * 1024 * 1024 * 1024,
  reportIntervalMs: 60 * 60 * 1000,
  scanLimit: 64,
  prune: DEFAULT_ARCHIVE_PRUNE_SETTINGS,
});
