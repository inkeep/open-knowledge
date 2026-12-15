import { describe, expect, it, vi } from 'vitest';
import {
  applyBackgroundThrottle,
  computeBackgroundThrottlingAllowed,
  type ThrottleableWebContents,
} from './background-throttle.ts';

function makeFakeWebContents(opts: { destroyed?: boolean } = {}) {
  const setBackgroundThrottling = vi.fn<(allowed: boolean) => void>();
  const wc: ThrottleableWebContents = {
    isDestroyed: () => opts.destroyed ?? false,
    setBackgroundThrottling,
  };
  return { wc, setBackgroundThrottling };
}

describe('computeBackgroundThrottlingAllowed', () => {
  it('suppresses throttling when there is pending work', () => {
    expect(computeBackgroundThrottlingAllowed({ hasPendingWork: true })).toBe(false);
  });

  it('allows throttling (OS default) when there is no pending work', () => {
    expect(computeBackgroundThrottlingAllowed({ hasPendingWork: false })).toBe(true);
  });
});

describe('applyBackgroundThrottle', () => {
  it('keeps timers alive (setBackgroundThrottling false) when work is pending', () => {
    const { wc, setBackgroundThrottling } = makeFakeWebContents();
    applyBackgroundThrottle(wc, { hasPendingWork: true });
    expect(setBackgroundThrottling).toHaveBeenCalledTimes(1);
    expect(setBackgroundThrottling).toHaveBeenCalledWith(false);
  });

  it('restores the OS default (setBackgroundThrottling true) when the window goes clean', () => {
    const { wc, setBackgroundThrottling } = makeFakeWebContents();
    applyBackgroundThrottle(wc, { hasPendingWork: true });
    applyBackgroundThrottle(wc, { hasPendingWork: false });
    expect(setBackgroundThrottling).toHaveBeenLastCalledWith(true);
  });

  it('does not touch a destroyed webContents (shutdown race guard)', () => {
    const { wc, setBackgroundThrottling } = makeFakeWebContents({ destroyed: true });
    applyBackgroundThrottle(wc, { hasPendingWork: true });
    expect(setBackgroundThrottling).not.toHaveBeenCalled();
  });
});
