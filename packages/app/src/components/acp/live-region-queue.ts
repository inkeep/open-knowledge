export interface LiveRegionQueue {
  announce(messages: readonly string[]): void;
  dispose(): void;
}

export const CLEAR_TO_WRITE_MS = 50;

export function createLiveRegionQueue(options: {
  region: () => Pick<HTMLElement, 'textContent'> | null;
  spacingMs: number;
}): LiveRegionQueue {
  const waiting: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let frame: number | null = null;

  const afterTwoFrames = (step: () => void): void => {
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = null;
        step();
      });
    });
  };

  const drain = (): void => {
    if (waiting.length === 0) {
      timer = null;
      return;
    }
    const cleared = options.region();
    if (cleared !== null) cleared.textContent = '';
    timer = setTimeout(
      () =>
        afterTwoFrames(() => {
          const next = waiting.shift();
          const region = options.region();
          if (next !== undefined && region !== null) region.textContent = next;
          timer = setTimeout(drain, options.spacingMs);
        }),
      CLEAR_TO_WRITE_MS,
    );
  };

  return {
    announce(messages: readonly string[]): void {
      if (messages.length === 0) return;
      waiting.push(...messages);
      if (timer === null) drain();
    },
    dispose(): void {
      waiting.length = 0;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    },
  };
}
