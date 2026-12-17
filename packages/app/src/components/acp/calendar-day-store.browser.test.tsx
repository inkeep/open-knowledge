import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useCalendarDayNow } from './calendar-day-store';

const dayOf = (ms: number) => new Date(ms).getDate();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useCalendarDayNow', () => {
  test('a stamp mounting the next morning reads today, not the day the store last refreshed', async () => {
    vi.setSystemTime(new Date(2026, 2, 2, 23, 59, 30));
    const overnight = renderHook(() => useCalendarDayNow());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(dayOf(overnight.result.current)).toBe(3);
    overnight.unmount();

    vi.setSystemTime(new Date(2026, 2, 4, 10, 3));
    const { result } = renderHook(() => useCalendarDayNow());

    expect(dayOf(result.current)).toBe(4);
  });

  test('the timer survives one of two stamps unmounting', async () => {
    vi.setSystemTime(new Date(2026, 2, 3, 23, 59, 30));
    const first = renderHook(() => useCalendarDayNow());
    const second = renderHook(() => useCalendarDayNow());

    first.unmount();
    expect(dayOf(second.result.current)).toBe(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(dayOf(second.result.current)).toBe(4);
  });

  test('a stamp resubscribing after the last one left is current again', async () => {
    vi.setSystemTime(new Date(2026, 2, 3, 20, 0));
    const only = renderHook(() => useCalendarDayNow());
    only.unmount();

    vi.setSystemTime(new Date(2026, 2, 4, 9, 15));
    const reopened = renderHook(() => useCalendarDayNow());

    expect(dayOf(reopened.result.current)).toBe(4);
  });
});
