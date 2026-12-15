import { afterEach, expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import {
  getWatcherDecisionRingSnapshot,
  recordWatcherDecision,
  resetWatcherDecisionDiagnostics,
  startWatcherDecisionSummary,
  WATCHER_DROP_SUMMARY_INTERVAL_MS,
} from './watcher-decisions.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetWatcherDecisionDiagnostics();
});

test('the drop summary logs on its interval until stopped, and stopping clears the decisions', () => {
  vi.useFakeTimers();
  const info = vi.spyOn(getLogger('file-watcher'), 'info');
  const stop = startWatcherDecisionSummary();

  recordWatcherDecision('drop-read-failed', 'create', '/tmp/notes/gone.md');
  vi.advanceTimersByTime(WATCHER_DROP_SUMMARY_INTERVAL_MS);
  expect(info).toHaveBeenCalledTimes(1);
  expect(info.mock.calls[0]?.[0]).toMatchObject({
    droppedSinceLastSummary: 1,
    dropTotals: { 'read-failed': 1 },
  });

  recordWatcherDecision('dispatched', 'create', '/tmp/notes/kept.md');
  stop();
  expect(getWatcherDecisionRingSnapshot()).toEqual([]);

  recordWatcherDecision('drop-read-failed', 'create', '/tmp/notes/late.md');
  vi.advanceTimersByTime(WATCHER_DROP_SUMMARY_INTERVAL_MS * 2);
  expect(info).toHaveBeenCalledTimes(1);
});

test('events past the native queue capacity are counted and reported even with no drops', () => {
  vi.useFakeTimers();
  const info = vi.spyOn(getLogger('file-watcher'), 'info');
  const stop = startWatcherDecisionSummary();

  recordWatcherDecision('unclassified-overflow', 'update', '/tmp/notes/busy.md');
  recordWatcherDecision('unclassified-overflow', 'update', '/tmp/notes/busier.md');
  vi.advanceTimersByTime(WATCHER_DROP_SUMMARY_INTERVAL_MS);

  expect(info).toHaveBeenCalledTimes(1);
  expect(info.mock.calls[0]?.[1]).toBe(
    '[file-watcher] drop summary: 0 event(s) dropped and 2 recorded as unclassified-overflow since last summary',
  );
  expect(info.mock.calls[0]?.[0]).toMatchObject({
    droppedSinceLastSummary: 0,
    unclassifiedSinceLastSummary: 2,
    unclassifiedOverflows: 2,
  });
  vi.advanceTimersByTime(WATCHER_DROP_SUMMARY_INTERVAL_MS);
  expect(info).toHaveBeenCalledTimes(1);
  stop();
});
