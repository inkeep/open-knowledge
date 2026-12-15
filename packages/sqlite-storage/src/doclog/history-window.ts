export const KEYFRAME_BLOCK_SEQS = 10_000;

export interface HistoryWindowSettings {
  readonly minTailBytes: number;
  readonly stateMultiple: number;
  readonly tailRows: number;
}

export const DEFAULT_HISTORY_WINDOW: HistoryWindowSettings = Object.freeze({
  minTailBytes: 1024 * 1024,
  stateMultiple: 4,
  tailRows: KEYFRAME_BLOCK_SEQS,
});

export interface HistoryWindow {
  readonly tailBytes: number;
  readonly blockBytes: number;
  readonly tailRows: number;
  readonly blockRows: number;
}

export function historyWindow(
  stateBytes: number,
  settings: HistoryWindowSettings = DEFAULT_HISTORY_WINDOW,
): HistoryWindow {
  const wanted = Math.max(settings.minTailBytes, settings.stateMultiple * stateBytes);
  const tailBytes = 2 ** Math.ceil(Math.log2(wanted));
  return {
    tailBytes,
    blockBytes: tailBytes / 2,
    tailRows: settings.tailRows,
    blockRows: settings.tailRows,
  };
}
