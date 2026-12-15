import { describe, expect, test, vi } from 'vitest';
import { createDocExtensions } from './doc-extensions.ts';
import { reportReconcileBothKept, reportReconcileCheckFailed } from './external-change.ts';
import { getLogger } from './logger.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { reconcile } from './reconciliation.ts';

const documentKinds = createDocExtensions();

describe('reportReconcileCheckFailed', () => {
  test('counts and logs a check-failed refusal with its failure detail, and ignores every other outcome', () => {
    resetMetrics();
    const warnSpy = vi.spyOn(getLogger('reconcile'), 'warn');
    try {
      const refused = reconcile(documentKinds, {
        docName: 'check-failed-doc',
        base: 'A\n\nB\n\nC\n',
        ours: 'A\n\nX\n\nB edited\n\nC\n',
        theirs: 'A\n\nX\n\nB\n\nC\n',
      });
      const merged = reconcile(documentKinds, {
        docName: 'merged-doc',
        base: 'A\n\nB\n',
        ours: 'A ours\n\nB\n',
        theirs: 'A\n\nB theirs\n',
      });

      reportReconcileCheckFailed('merged-doc', merged, 'watcher');
      reportReconcileCheckFailed('check-failed-doc', refused, 'branch-switch');

      expect(getMetrics().reconcileCheckFailed).toBe(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toEqual({
        docName: 'check-failed-doc',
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
      'counted-doc',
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
