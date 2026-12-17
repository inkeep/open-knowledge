import { describe, expect, test, vi } from 'vitest';
import { reportReconcileBothKept, reportReconcileCheckFailed } from './external-change.ts';
import { getLogger } from './logger.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { reconcile } from './reconciliation.ts';

describe('reportReconcileCheckFailed', () => {
  test('counts and logs a check-failed refusal with its failure detail, and ignores every other outcome', () => {
    resetMetrics();
    const warnSpy = vi.spyOn(getLogger('reconcile'), 'warn');
    try {
      const refused = reconcile({
        documentPath: 'check-failed-doc.md',
        base: 'A\n\nB\n\nC\n',
        ours: 'A\n\nX\n\nB edited\n\nC\n',
        theirs: 'A\n\nX\n\nB\n\nC\n',
      });
      const merged = reconcile({
        documentPath: 'merged-doc.md',
        base: 'A\n\nB\n',
        ours: 'A ours\n\nB\n',
        theirs: 'A\n\nB theirs\n',
      });

      reportReconcileCheckFailed('merged-doc.md', merged, 'watcher');
      reportReconcileCheckFailed('check-failed-doc.md', refused, 'branch-switch');

      expect(getMetrics().reconcileCheckFailed).toBe(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toEqual({
        documentPath: 'check-failed-doc.md',
        site: 'branch-switch',
        failure: { check: 'single-occurrence', outputBlockIndex: 2 },
      });
    } finally {
      warnSpy.mockRestore();
      resetMetrics();
    }
  });
});

describe('reportReconcileBothKept', () => {
  test('counts the merge once and only the blocks that landed twice', () => {
    resetMetrics();
    reportReconcileBothKept(
      'counted-doc.md',
      [
        { blockIndex: 0, base: 'A', ours: 'A ours', theirs: 'A theirs', landed: 'both' },
        { blockIndex: 1, base: 'B', ours: '', theirs: 'B theirs', landed: 'theirs' },
      ],
      'watcher',
    );
    expect(getMetrics().reconcileBothKept).toBe(1);
    expect(getMetrics().reconcileBothKeptBlocks).toBe(1);
    resetMetrics();
  });
});
