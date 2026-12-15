import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';

export interface BackgroundStatusSource {
  status(): BackgroundHostStatus;
  onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
}

export interface BackgroundRuns {
  runs(): number;
  nextRun(after: number, ended: AbortSignal): Promise<void>;
  dispose(): void;
}

export function watchBackgroundRuns(source: BackgroundStatusSource): BackgroundRuns {
  let runs = 0;
  const waiting = new Set<() => void>();
  const stop = source.onStatus((status) => {
    if (status !== 'running') return;
    runs += 1;
    for (const wake of waiting) wake();
  });
  return {
    runs: () => runs,
    nextRun(after, ended) {
      if (runs > after || ended.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const wake = () => {
          waiting.delete(wake);
          ended.removeEventListener('abort', wake);
          resolve();
        };
        waiting.add(wake);
        ended.addEventListener('abort', wake, { once: true });
      });
    },
    dispose: stop,
  };
}
