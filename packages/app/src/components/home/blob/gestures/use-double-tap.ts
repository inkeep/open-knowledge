import { useEffect, useRef } from 'react';

export const DOUBLE_TAP_MS = 350;

export function useDoubleTap(onDoubleTap: () => void): { tap: () => void; cancel: () => void } {
  const taps = useRef({ count: 0, last: Number.NEGATIVE_INFINITY });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    tap: () => {
      const now = performance.now();
      const state = taps.current;
      state.count = now - state.last < DOUBLE_TAP_MS ? state.count + 1 : 1;
      state.last = now;
      clearTimeout(timer.current);
      if (state.count === 2) timer.current = setTimeout(onDoubleTap, DOUBLE_TAP_MS);
    },
    cancel: () => clearTimeout(timer.current),
  };
}
