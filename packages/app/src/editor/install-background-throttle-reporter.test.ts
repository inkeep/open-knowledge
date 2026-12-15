import { describe, expect, it } from 'vitest';
import { installBackgroundThrottleReporter } from './install-background-throttle-reporter';

function makeFakePool(initial: boolean) {
  let pending = initial;
  const listeners = new Set<() => void>();
  return {
    setPending(next: boolean) {
      pending = next;
      for (const cb of listeners) cb();
    },
    hasAnyUnsyncedWork: () => pending,
    addUnsyncedWorkListener: (cb: () => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    listenerCount: () => listeners.size,
  };
}

describe('installBackgroundThrottleReporter', () => {
  it('seeds main with the current state on install', () => {
    const pool = makeFakePool(false);
    const reports: { hasPendingWork: boolean }[] = [];
    installBackgroundThrottleReporter({
      hasAnyUnsyncedWork: pool.hasAnyUnsyncedWork,
      addUnsyncedWorkListener: pool.addUnsyncedWorkListener,
      report: (s) => reports.push(s),
    });
    expect(reports).toEqual([{ hasPendingWork: false }]);
  });

  it('reports the true↔false transitions', () => {
    const pool = makeFakePool(false);
    const reports: { hasPendingWork: boolean }[] = [];
    installBackgroundThrottleReporter({
      hasAnyUnsyncedWork: pool.hasAnyUnsyncedWork,
      addUnsyncedWorkListener: pool.addUnsyncedWorkListener,
      report: (s) => reports.push(s),
    });
    pool.setPending(true);
    pool.setPending(false);
    expect(reports).toEqual([
      { hasPendingWork: false },
      { hasPendingWork: true },
      { hasPendingWork: false },
    ]);
  });

  it('dedupes: a burst that does not cross the edge reports once', () => {
    const pool = makeFakePool(false);
    const reports: { hasPendingWork: boolean }[] = [];
    installBackgroundThrottleReporter({
      hasAnyUnsyncedWork: pool.hasAnyUnsyncedWork,
      addUnsyncedWorkListener: pool.addUnsyncedWorkListener,
      report: (s) => reports.push(s),
    });
    pool.setPending(true);
    pool.setPending(true);
    pool.setPending(true);
    expect(reports.filter((r) => r.hasPendingWork)).toHaveLength(1);
  });

  it('stops reporting after unsubscribe', () => {
    const pool = makeFakePool(false);
    const reports: { hasPendingWork: boolean }[] = [];
    const stop = installBackgroundThrottleReporter({
      hasAnyUnsyncedWork: pool.hasAnyUnsyncedWork,
      addUnsyncedWorkListener: pool.addUnsyncedWorkListener,
      report: (s) => reports.push(s),
    });
    stop();
    expect(pool.listenerCount()).toBe(0);
    pool.setPending(true);
    expect(reports).toHaveLength(1);
  });
});
