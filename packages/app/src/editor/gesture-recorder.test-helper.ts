import { onTestFinished } from 'vitest';

export function recordPressCounts(type: 'click' | 'auxclick' | 'mousedown'): () => number[] {
  const counts: number[] = [];
  const note = (event: MouseEvent): void => {
    counts.push(event.detail);
  };
  window.addEventListener(type, note, true);
  onTestFinished(() => window.removeEventListener(type, note, true));
  return () => [...counts];
}

export function recordKeyRepeats(key: string): () => boolean[] {
  const repeats: boolean[] = [];
  const note = (event: KeyboardEvent): void => {
    if (event.key === key) repeats.push(event.repeat);
  };
  window.addEventListener('keydown', note, true);
  onTestFinished(() => window.removeEventListener('keydown', note, true));
  return () => [...repeats];
}
