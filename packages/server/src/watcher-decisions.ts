import { classifyFsPath, normalizeFsPath } from './fs-traced.ts';
import { getLogger } from './logger.ts';
import { getMeter } from './telemetry.ts';
import { type WatcherClock, watcherClock } from './watcher-clock.ts';

const log = getLogger('file-watcher');

type WatcherDropReason =
  | 'symlink-escape'
  | 'link'
  | 'filter-excluded'
  | 'read-failed'
  | 'reserved-doc'
  | 'stat-failed'
  | 'deleted-during-observation';

type WatcherDecision =
  | 'dispatched'
  | 'self-write-skip'
  | 'superseded-own-write-skip'
  | 'outside-write-over-own-write'
  | 'self-removal-skip'
  | 'unclassified-overflow'
  | `drop-${WatcherDropReason}`;

export type WatcherDecisionRecorder = (
  decision: WatcherDecision,
  kind: string,
  rawPath: string,
) => void;

export interface WatcherDecisionRecord {
  ts: number;
  decision: WatcherDecision;
  kind: string;
  path: string;
  pathRole: string;
}

export { isStructurallyUnwatched } from './content-filter.ts';

const WATCHER_DECISION_RING_CAPACITY = 256;
const watcherDecisionRing: WatcherDecisionRecord[] = [];

const watcherDropCounts = new Map<WatcherDropReason, number>();
let watcherDispatchedCount = 0;
let watcherSelfWriteSkipCount = 0;
let watcherSupersededOwnWriteSkipCount = 0;
let watcherOutsideWriteOverOwnWriteCount = 0;
let watcherSelfRemovalSkipCount = 0;
let watcherUnclassifiedOverflowCount = 0;
let watcherDropsSinceLastSummary = 0;
let watcherOverflowsSinceLastSummary = 0;

let _fwDropsCounterCache: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;
function _fileWatcherDropsCounter() {
  _fwDropsCounterCache ||= getMeter().createCounter('ok.file_watcher.drops', {
    description: 'File-watcher events dropped before dispatch, by bounded reason',
  });
  return _fwDropsCounterCache;
}

export function recordWatcherDecision(
  decision: WatcherDecision,
  kind: string,
  rawPath: string,
): void {
  watcherDecisionRing.push({
    ts: watcherClock().now(),
    decision,
    kind,
    path: normalizeFsPath(rawPath),
    pathRole: classifyFsPath(rawPath),
  });
  if (watcherDecisionRing.length > WATCHER_DECISION_RING_CAPACITY) {
    watcherDecisionRing.shift();
  }
  if (decision === 'dispatched') {
    watcherDispatchedCount++;
    return;
  }
  if (decision === 'self-write-skip') {
    watcherSelfWriteSkipCount++;
    return;
  }
  if (decision === 'superseded-own-write-skip') {
    watcherSupersededOwnWriteSkipCount++;
    return;
  }
  if (decision === 'outside-write-over-own-write') {
    watcherOutsideWriteOverOwnWriteCount++;
    return;
  }
  if (decision === 'self-removal-skip') {
    watcherSelfRemovalSkipCount++;
    return;
  }
  if (decision === 'unclassified-overflow') {
    watcherUnclassifiedOverflowCount++;
    watcherOverflowsSinceLastSummary++;
    return;
  }
  const reason = decision.slice('drop-'.length) as WatcherDropReason;
  watcherDropCounts.set(reason, (watcherDropCounts.get(reason) ?? 0) + 1);
  watcherDropsSinceLastSummary++;
  _fileWatcherDropsCounter().add(1, { 'disk.drop_reason': reason });
}

export function getWatcherDecisionRingSnapshot(): WatcherDecisionRecord[] {
  return watcherDecisionRing.map((record) => ({ ...record }));
}

export const WATCHER_DROP_SUMMARY_INTERVAL_MS = 60_000;

export function logWatcherDropSummary(): void {
  if (watcherDropsSinceLastSummary === 0 && watcherOverflowsSinceLastSummary === 0) return;
  const droppedSinceLastSummary = watcherDropsSinceLastSummary;
  const unclassifiedSinceLastSummary = watcherOverflowsSinceLastSummary;
  watcherDropsSinceLastSummary = 0;
  watcherOverflowsSinceLastSummary = 0;
  const dropTotals: Record<string, number> = {};
  for (const [reason, count] of watcherDropCounts) {
    dropTotals[reason] = count;
  }
  log.info(
    {
      droppedSinceLastSummary,
      unclassifiedSinceLastSummary,
      dropTotals,
      dispatched: watcherDispatchedCount,
      selfWriteSkips: watcherSelfWriteSkipCount,
      supersededOwnWriteSkips: watcherSupersededOwnWriteSkipCount,
      outsideWritesOverOwnWrites: watcherOutsideWriteOverOwnWriteCount,
      selfRemovalSkips: watcherSelfRemovalSkipCount,
      unclassifiedOverflows: watcherUnclassifiedOverflowCount,
    },
    unclassifiedSinceLastSummary === 0
      ? `[file-watcher] drop summary: ${droppedSinceLastSummary} event(s) dropped since last summary`
      : `[file-watcher] drop summary: ${droppedSinceLastSummary} event(s) dropped and ${unclassifiedSinceLastSummary} recorded as unclassified-overflow since last summary`,
  );
}

export function resetWatcherDecisionDiagnostics(): void {
  watcherDecisionRing.length = 0;
  watcherDropCounts.clear();
  watcherDispatchedCount = 0;
  watcherSelfWriteSkipCount = 0;
  watcherSupersededOwnWriteSkipCount = 0;
  watcherOutsideWriteOverOwnWriteCount = 0;
  watcherSelfRemovalSkipCount = 0;
  watcherUnclassifiedOverflowCount = 0;
  watcherDropsSinceLastSummary = 0;
  watcherOverflowsSinceLastSummary = 0;
}

export function startWatcherDecisionSummary(clock: WatcherClock = watcherClock()): () => void {
  const interval = clock.setInterval(logWatcherDropSummary, WATCHER_DROP_SUMMARY_INTERVAL_MS);
  interval.unref();
  return () => {
    clock.clearInterval(interval);
    resetWatcherDecisionDiagnostics();
  };
}
