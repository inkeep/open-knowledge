import { useRef } from 'react';
import { nextRageStreak, RAGE_STREAK_TO_REVEAL } from '@/components/blob-run/ok-blob-runner-logic';

export function useRageStreak(onReveal: (() => void) | undefined): () => void {
  const streakRef = useRef(0);
  const lastRageAtRef = useRef<number | null>(null);
  return () => {
    if (onReveal === undefined) return;
    const now =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const previous = lastRageAtRef.current;
    const dt = previous === null ? Number.POSITIVE_INFINITY : now - previous;
    lastRageAtRef.current = now;
    const streak = nextRageStreak(streakRef.current, dt);
    streakRef.current = streak;
    if (streak < RAGE_STREAK_TO_REVEAL) return;
    streakRef.current = 0;
    onReveal();
  };
}
