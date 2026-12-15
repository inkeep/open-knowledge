export interface KeyedFileChangeTiming {
  readonly retryDelaysMs: readonly number[];
  readonly retryWindowMs: number;
  readonly now: () => number;
  readonly jitter: () => number;
  readonly wait: (ms: number, signal: AbortSignal) => Promise<boolean>;
}

export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (waited: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      resolve(waited);
    };
    const aborted = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

export const KEYED_FILE_CHANGE_TIMING: KeyedFileChangeTiming = {
  retryDelaysMs: [500, 1500, 3500],
  retryWindowMs: 20_000,
  now: () => performance.now(),
  jitter: () => 0.8 + Math.random() * 0.4,
  wait: waitUnlessAborted,
};
