import { useEffect, useRef, useState } from 'react';

const BUSY_SHOW_DELAY_MS = 200;
const BUSY_MIN_VISIBLE_MS = 300;

export function useDelayedBusy(active: boolean): boolean {
  const [shown, setShown] = useState(false);
  const shownAt = useRef(0);

  useEffect(() => {
    if (active) {
      if (shown) return;
      const timer = setTimeout(() => {
        shownAt.current = performance.now();
        setShown(true);
      }, BUSY_SHOW_DELAY_MS);
      return () => clearTimeout(timer);
    }
    if (!shown) return;
    const remaining = BUSY_MIN_VISIBLE_MS - (performance.now() - shownAt.current);
    const timer = setTimeout(() => setShown(false), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [active, shown]);

  return shown;
}
