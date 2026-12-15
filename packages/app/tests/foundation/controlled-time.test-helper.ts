import { act } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';

export function useControlledTime(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

export async function framesPassed(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await act(
    () =>
      new Promise<void>((resolve) => {
        const settle = () => {
          signal.removeEventListener('abort', stop);
          resolve();
        };
        const stop = () => {
          cancelAnimationFrame(frame);
          settle();
        };
        let frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(settle);
        });
        signal.addEventListener('abort', stop, { once: true });
      }),
  );
  signal.throwIfAborted();
}

export async function clickAndFlush(button: HTMLElement): Promise<void> {
  await act(async () => {
    button.click();
    await vi.advanceTimersByTimeAsync(0);
  });
}

export async function advanceTime(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

export async function transitionsSettled(): Promise<void> {
  await Promise.all(
    document
      .getAnimations()
      .filter((animation) => animation instanceof CSSTransition)
      .map((animation) => animation.finished),
  );
}
