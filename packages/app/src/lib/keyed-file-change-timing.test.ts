import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitUnlessAborted } from './keyed-file-change-timing';

describe('waitUnlessAborted', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves true once the delay passes', async () => {
    vi.useFakeTimers();
    let settled: boolean | undefined;
    const waited = waitUnlessAborted(500, new AbortController().signal).then((value) => {
      settled = value;
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waited;
    expect(settled).toBe(true);
  });

  it('resolves false as soon as the signal aborts during the delay and leaves no timer behind', async () => {
    vi.useFakeTimers();
    const leave = new AbortController();
    const waited = waitUnlessAborted(5_000, leave.signal);

    leave.abort();

    expect(await waited).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves false without starting a timer when the signal has already aborted', async () => {
    vi.useFakeTimers();
    const leave = new AbortController();
    leave.abort();

    expect(await waitUnlessAborted(5_000, leave.signal)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
