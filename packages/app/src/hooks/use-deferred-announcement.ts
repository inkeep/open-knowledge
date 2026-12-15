import { useEffect, useState } from 'react';

export function useDeferredAnnouncement(delayMs: number): boolean {
  const [announced, setAnnounced] = useState(false);

  useEffect(() => {
    let frame = 0;
    const timer = setTimeout(() => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setAnnounced(true));
      });
    }, delayMs);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [delayMs]);

  return announced;
}
