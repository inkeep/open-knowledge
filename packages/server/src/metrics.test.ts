import { CC1_CHANNEL_SERVER_INFO } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  getMetrics,
  handleCollabSocketError,
  incrementAssetNameRefused,
  incrementAssetRenameHalfApplied,
  incrementBatch,
  incrementBranchSwitch,
  incrementBridgeMergeContentLoss,
  incrementBridgeToleranceApplied,
  incrementCollabSocketFilteredError,
  incrementConcurrentOverwriteRefused,
  incrementConflict,
  incrementKeyframePruneError,
  incrementKeyframeWriteError,
  incrementLedgerAppendDiscarded,
  incrementLedgerAppendError,
  incrementLedgerAppendRedundantSkip,
  incrementLedgerAppendRefusal,
  incrementLedgerAppendRetry,
  incrementLedgerRedundancyCheckError,
  incrementMapDrivenSpliceApplied,
  incrementMapDrivenSpliceFallback,
  incrementMapDrivenSpliceMemoHit,
  incrementMapDrivenSpliceMemoSkip,
  incrementObserverAResidualMergeSpliceUnavailable,
  incrementPark,
  incrementReconcile,
  incrementStaleExternalWriteRefused,
  incrementUpstreamImport,
  incrementWriterLeaseLost,
  recordHistoryReadMs,
  recordLedgerAppendLagMs,
  recordSerializeBlockMemoReport,
  resetMetrics,
  setCC1LastSeq,
} from './metrics';

describe('reconciliation metrics', () => {
  test('starts with zero counters', () => {
    resetMetrics();
    const m = getMetrics();
    expect(m.reconcileCount).toBe(0);
    expect(m.conflictCount).toBe(0);
    expect(m.batchCount).toBe(0);
    expect(m.upstreamImportCount).toBe(0);
    expect(m.branchSwitchCount).toBe(0);
    expect(m.parkCount).toBe(0);
    expect(m.bridgeMergeContentLoss).toBe(0);
  });

  test('the bridge merge content-loss counter counts each loss (SPEC §6 R9)', () => {
    resetMetrics();
    incrementBridgeMergeContentLoss();
    incrementBridgeMergeContentLoss();
    incrementBridgeMergeContentLoss();
    const m = getMetrics();
    expect(m.bridgeMergeContentLoss).toBe(3);
  });

  test('increments each counter independently', () => {
    resetMetrics();
    incrementReconcile();
    incrementReconcile();
    incrementConflict();
    incrementBatch();
    incrementBatch();
    incrementBatch();
    incrementUpstreamImport();
    incrementBranchSwitch();
    incrementPark();
    incrementPark();

    const m = getMetrics();
    expect(m.reconcileCount).toBe(2);
    expect(m.conflictCount).toBe(1);
    expect(m.batchCount).toBe(3);
    expect(m.upstreamImportCount).toBe(1);
    expect(m.branchSwitchCount).toBe(1);
    expect(m.parkCount).toBe(2);
  });

  test('stale-write refusal does not count as a merge conflict or content loss', () => {
    resetMetrics();
    incrementStaleExternalWriteRefused();
    const metrics = getMetrics();
    expect(metrics.staleExternalWriteRefused).toBe(1);
    expect(metrics.conflictCount).toBe(0);
    resetMetrics();
    expect(getMetrics().staleExternalWriteRefused).toBe(0);
  });

  test('concurrent-overwrite refusal counts on its own axis and resets', () => {
    resetMetrics();
    incrementConcurrentOverwriteRefused();
    incrementConcurrentOverwriteRefused();
    const metrics = getMetrics();
    expect(metrics.concurrentOverwriteRefused).toBe(2);
    expect(metrics.staleExternalWriteRefused).toBe(0);
    expect(metrics.conflictCount).toBe(0);
    resetMetrics();
    expect(getMetrics().concurrentOverwriteRefused).toBe(0);
  });

  test('map-driven splice counters: applied increments and fallback is keyed by reason', () => {
    resetMetrics();
    incrementMapDrivenSpliceApplied();
    incrementMapDrivenSpliceApplied();
    incrementMapDrivenSpliceFallback('parse-error');
    incrementMapDrivenSpliceFallback('parse-error');
    incrementMapDrivenSpliceFallback('text-mismatch');
    incrementMapDrivenSpliceFallback('synthetic-doc');
    incrementMapDrivenSpliceFallback('missing-position');
    const m = getMetrics();
    expect(m.mapDrivenSpliceApplied).toBe(2);
    expect(m.mapDrivenSpliceFallback).toEqual({
      'parse-error': 2,
      'text-mismatch': 1,
      'synthetic-doc': 1,
      'missing-position': 1,
    });
  });

  test('getMetrics returns a snapshot (not a reference)', () => {
    resetMetrics();
    incrementReconcile();
    const snapshot = getMetrics();
    incrementReconcile();
    expect(snapshot.reconcileCount).toBe(1);
    expect(getMetrics().reconcileCount).toBe(2);
  });

  test('the map-driven splice memo counters accumulate and snapshot independently', () => {
    resetMetrics();
    incrementMapDrivenSpliceMemoHit();
    incrementMapDrivenSpliceMemoSkip('narrowed');
    incrementMapDrivenSpliceMemoSkip('narrowed');
    incrementMapDrivenSpliceMemoSkip('entry-already-current');
    const first = getMetrics();
    expect(first.mapDrivenSpliceMemoHits).toBe(1);
    expect(first.mapDrivenSpliceMemoSkips).toEqual({ narrowed: 2, 'entry-already-current': 1 });

    incrementMapDrivenSpliceMemoHit();
    incrementMapDrivenSpliceMemoSkip('position-not-numeric');
    const second = getMetrics();
    expect(second.mapDrivenSpliceMemoHits).toBe(2);
    expect(second.mapDrivenSpliceMemoSkips).toEqual({
      narrowed: 2,
      'entry-already-current': 1,
      'position-not-numeric': 1,
    });
    expect(first.mapDrivenSpliceMemoHits).toBe(1);
    expect(first.mapDrivenSpliceMemoSkips).toEqual({ narrowed: 2, 'entry-already-current': 1 });
  });

  test('serialize block memo reports accumulate outcomes and block counts and snapshot independently', () => {
    resetMetrics();
    recordSerializeBlockMemoReport({ outcome: 'cold', reusedBlocks: 0, convertedBlocks: 4 });
    recordSerializeBlockMemoReport({ outcome: 'reused', reusedBlocks: 3, convertedBlocks: 1 });
    recordSerializeBlockMemoReport({ outcome: 'reused', reusedBlocks: 2, convertedBlocks: 2 });
    const first = getMetrics();
    recordSerializeBlockMemoReport({ outcome: 'key-changed', reusedBlocks: 0, convertedBlocks: 4 });
    expect(first.serializeBlockMemoOutcomes).toEqual({ cold: 1, reused: 2 });
    expect(first.serializeBlockMemoBlocksReused).toBe(5);
    expect(first.serializeBlockMemoBlocksConverted).toBe(7);
    const second = getMetrics();
    expect(second.serializeBlockMemoOutcomes).toEqual({ cold: 1, reused: 2, 'key-changed': 1 });
    expect(second.serializeBlockMemoBlocksConverted).toBe(11);
  });

  test('the half-applied rename counter snapshots independently', () => {
    resetMetrics();
    incrementAssetRenameHalfApplied('reverted');
    const first = getMetrics();
    incrementAssetRenameHalfApplied('stuck');
    expect(first.assetRenamesHalfApplied).toEqual({ reverted: 1 });
    expect(getMetrics().assetRenamesHalfApplied).toEqual({ reverted: 1, stuck: 1 });
  });

  test('resetMetrics clears all counters', () => {
    incrementReconcile();
    incrementConflict();
    incrementBatch();
    incrementBranchSwitch();
    incrementPark();
    setCC1LastSeq(CC1_CHANNEL_SERVER_INFO, 7);
    incrementBridgeToleranceApplied('trailing-newline');
    incrementMapDrivenSpliceFallback('parse-error');
    incrementMapDrivenSpliceMemoSkip('narrowed');
    recordSerializeBlockMemoReport({ outcome: 'no-match', reusedBlocks: 0, convertedBlocks: 1 });
    incrementAssetNameRefused('name-taken');
    incrementAssetRenameHalfApplied('stuck');
    incrementObserverAResidualMergeSpliceUnavailable('not-settled');
    const recordValued = [
      'cc1LastSeq',
      'bridgeToleranceApplied',
      'mapDrivenSpliceFallback',
      'mapDrivenSpliceMemoSkips',
      'serializeBlockMemoOutcomes',
      'assetNamesRefused',
      'assetRenamesHalfApplied',
      'observerAResidualMergeSpliceUnavailable',
    ];
    const resetToEmptyRecord = [
      ...recordValued,
      'storeDiskCompare',
      'receiptIntakeSkip',
      'managedArtifactMerge',
      'enginelessStore',
      'enginelessIntake',
    ];
    const before = getMetrics() as unknown as Record<string, unknown>;
    for (const key of recordValued) {
      expect(before[key], `${key} was not driven off {} before resetMetrics`).not.toEqual({});
    }
    resetMetrics();
    const m = getMetrics();
    for (const [key, value] of Object.entries(m)) {
      if (resetToEmptyRecord.includes(key)) {
        expect(value).toEqual({});
      } else {
        expect(value).toBe(0);
      }
    }
  });
});

describe('collab-socket error filter (precedent §23)', () => {
  test('handleCollabSocketError filters EPIPE and increments epipe counter', () => {
    resetMetrics();
    const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) as NodeJS.ErrnoException;
    const filtered = handleCollabSocketError(err);
    expect(filtered).toBe(true);
    const m = getMetrics();
    expect(m.collabSocketEpipeCount).toBe(1);
    expect(m.collabSocketEconnresetCount).toBe(0);
  });

  test('handleCollabSocketError filters ECONNRESET and increments econnreset counter', () => {
    resetMetrics();
    const err = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
    }) as NodeJS.ErrnoException;
    const filtered = handleCollabSocketError(err);
    expect(filtered).toBe(true);
    const m = getMetrics();
    expect(m.collabSocketEpipeCount).toBe(0);
    expect(m.collabSocketEconnresetCount).toBe(1);
  });

  test('handleCollabSocketError does NOT filter other error codes', () => {
    resetMetrics();
    const codes = [
      'ETIMEDOUT',
      'ECONNABORTED',
      'ENOTCONN',
      'ECONNREFUSED',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPROTO',
      undefined,
    ];
    for (const code of codes) {
      const err = Object.assign(new Error(`simulated ${code ?? 'no-code'}`), {
        code,
      }) as NodeJS.ErrnoException;
      const filtered = handleCollabSocketError(err);
      expect(filtered).toBe(false);
    }
    const m = getMetrics();
    expect(m.collabSocketEpipeCount).toBe(0);
    expect(m.collabSocketEconnresetCount).toBe(0);
  });

  test('handleCollabSocketError counters accumulate across multiple calls', () => {
    resetMetrics();
    for (let i = 0; i < 5; i++) {
      const err = Object.assign(new Error('EPIPE'), { code: 'EPIPE' }) as NodeJS.ErrnoException;
      handleCollabSocketError(err);
    }
    for (let i = 0; i < 3; i++) {
      const err = Object.assign(new Error('ECONNRESET'), {
        code: 'ECONNRESET',
      }) as NodeJS.ErrnoException;
      handleCollabSocketError(err);
    }
    const m = getMetrics();
    expect(m.collabSocketEpipeCount).toBe(5);
    expect(m.collabSocketEconnresetCount).toBe(3);
  });

  test('incrementCollabSocketFilteredError low-level API still works (for test harnesses)', () => {
    resetMetrics();
    incrementCollabSocketFilteredError('EPIPE');
    incrementCollabSocketFilteredError('EPIPE');
    incrementCollabSocketFilteredError('ECONNRESET');
    const m = getMetrics();
    expect(m.collabSocketEpipeCount).toBe(2);
    expect(m.collabSocketEconnresetCount).toBe(1);
  });

  test('getMetrics snapshot includes collab-socket fields (wire contract for /v1/local/metrics/reconciliation)', () => {
    resetMetrics();
    const m = getMetrics();
    expect(m).toHaveProperty('collabSocketEpipeCount');
    expect(m).toHaveProperty('collabSocketEconnresetCount');
    expect(typeof m.collabSocketEpipeCount).toBe('number');
    expect(typeof m.collabSocketEconnresetCount).toBe('number');
  });
});

describe('ledger append metrics', () => {
  test('append errors count independently by write path', () => {
    resetMetrics();
    incrementLedgerAppendError('socket');
    incrementLedgerAppendError('socket');
    incrementLedgerAppendError('agent');
    incrementLedgerAppendError('residual');
    const m = getMetrics();
    expect(m.ledgerAppendErrorsSocket).toBe(2);
    expect(m.ledgerAppendErrorsAgent).toBe(1);
    expect(m.ledgerAppendErrorsResidual).toBe(1);
  });

  test('retry attempts count separately from append errors', () => {
    resetMetrics();
    incrementLedgerAppendRetry();
    incrementLedgerAppendRetry();
    incrementLedgerAppendRetry();
    incrementLedgerAppendError('residual');
    const m = getMetrics();
    expect(m.ledgerAppendRetries).toBe(3);
    expect(m.ledgerAppendErrorsResidual).toBe(1);
  });

  test('refusal episodes count separately from retries and append errors', () => {
    resetMetrics();
    incrementLedgerAppendRefusal();
    incrementLedgerAppendRetry();
    incrementLedgerAppendRetry();
    incrementLedgerAppendError('residual');
    const m = getMetrics();
    expect(m.ledgerAppendRefusals).toBe(1);
    expect(m.ledgerAppendRetries).toBe(2);
    expect(m.ledgerAppendErrorsResidual).toBe(1);
  });

  test('discarded writes accumulate across segments while the refusal count stays one-shot', () => {
    resetMetrics();
    incrementLedgerAppendRefusal();
    incrementLedgerAppendDiscarded(1, 40);
    incrementLedgerAppendDiscarded(1, 60);
    incrementLedgerAppendDiscarded(2, 100);
    const m = getMetrics();
    expect(m.ledgerAppendDiscardedUpdates).toBe(4);
    expect(m.ledgerAppendDiscardedBytes).toBe(200);
    expect(m.ledgerAppendRefusals).toBe(1);
  });

  test('redundant skips count on their own axis, apart from appends and errors', () => {
    resetMetrics();
    incrementLedgerAppendRedundantSkip();
    incrementLedgerAppendRedundantSkip();
    recordLedgerAppendLagMs(5);
    incrementLedgerAppendError('socket');
    const m = getMetrics();
    expect(m.ledgerAppendRedundantSkips).toBe(2);
    expect(m.ledgerAppendLagCount).toBe(1);
    expect(m.ledgerAppendErrorsSocket).toBe(1);
  });

  test('redundancy-check errors count apart from the skips they displace', () => {
    resetMetrics();
    incrementLedgerRedundancyCheckError();
    incrementLedgerRedundancyCheckError();
    incrementLedgerAppendRedundantSkip();
    const m = getMetrics();
    expect(m.ledgerRedundancyCheckErrors).toBe(2);
    expect(m.ledgerAppendRedundantSkips).toBe(1);
  });

  test('keyframe write failures count separately from append failures', () => {
    resetMetrics();
    incrementKeyframeWriteError();
    incrementKeyframeWriteError();
    incrementLedgerAppendError('agent');
    const m = getMetrics();
    expect(m.keyframeWriteErrors).toBe(2);
    expect(m.ledgerAppendErrorsAgent).toBe(1);
  });

  test('keyframe prune failures count apart from keyframe write failures and reset', () => {
    resetMetrics();
    incrementKeyframePruneError();
    const m = getMetrics();
    expect(m.keyframePruneErrors).toBe(1);
    expect(m.keyframeWriteErrors).toBe(0);
    resetMetrics();
    expect(getMetrics().keyframePruneErrors).toBe(0);
  });

  test('lease losses count separately from append and keyframe failures', () => {
    resetMetrics();
    incrementWriterLeaseLost();
    incrementKeyframeWriteError();
    incrementLedgerAppendError('socket');
    const m = getMetrics();
    expect(m.writerLeaseLost).toBe(1);
    expect(m.keyframeWriteErrors).toBe(1);
    expect(m.ledgerAppendErrorsSocket).toBe(1);
  });

  test('durability-lag samples accumulate count, total, and max', () => {
    resetMetrics();
    recordLedgerAppendLagMs(4);
    recordLedgerAppendLagMs(10);
    recordLedgerAppendLagMs(6);
    const m = getMetrics();
    expect(m.ledgerAppendLagCount).toBe(3);
    expect(m.ledgerAppendLagTotalMs).toBe(20);
    expect(m.ledgerAppendLagMaxMs).toBe(10);
  });

  test('a negative lag sample clamps to zero rather than corrupting the total', () => {
    resetMetrics();
    recordLedgerAppendLagMs(-3);
    recordLedgerAppendLagMs(8);
    const m = getMetrics();
    expect(m.ledgerAppendLagCount).toBe(2);
    expect(m.ledgerAppendLagTotalMs).toBe(8);
    expect(m.ledgerAppendLagMaxMs).toBe(8);
  });

  test('history-read samples accumulate count, total, and max, clamping negatives', () => {
    resetMetrics();
    recordHistoryReadMs(5);
    recordHistoryReadMs(12);
    recordHistoryReadMs(-4);
    const m = getMetrics();
    expect(m.historyReadCount).toBe(3);
    expect(m.historyReadTotalMs).toBe(17);
    expect(m.historyReadMaxMs).toBe(12);
  });

  test('getMetrics snapshot includes durable-storage fields (wire contract for /v1/local/metrics/reconciliation)', () => {
    resetMetrics();
    const m = getMetrics();
    for (const key of [
      'ledgerAppendErrorsSocket',
      'ledgerAppendErrorsAgent',
      'ledgerAppendErrorsResidual',
      'ledgerAppendRetries',
      'ledgerAppendRefusals',
      'ledgerAppendDiscardedUpdates',
      'ledgerAppendDiscardedBytes',
      'ledgerAppendRedundantSkips',
      'ledgerRedundancyCheckErrors',
      'keyframeWriteErrors',
      'keyframePruneErrors',
      'headMirrorProjectionErrors',
      'headMirrorGuardRejections',
      'linkTablesOversizedPages',
      'linkResolveQuarantinedSources',
      'linkResolveStuckChunks',
      'rebuildQuarantines',
      'rebuildRefusals',
      'linkTablesBackfillPageFailures',
      'headMirrorSweepErrors',
      'headMirrorReclaimErrors',
      'writerLeaseLost',
      'ledgerAppendLagCount',
      'ledgerAppendLagTotalMs',
      'ledgerAppendLagMaxMs',
      'historyReadCount',
      'historyReadTotalMs',
      'historyReadMaxMs',
    ] as const) {
      expect(m).toHaveProperty(key);
      expect(typeof m[key]).toBe('number');
    }
  });
});
