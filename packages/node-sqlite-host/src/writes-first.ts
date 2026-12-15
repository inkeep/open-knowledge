const WRITES_FIRST_MAX_WAIT_MS = 2_000;
const WAIT_PER_TIME_SINCE_LAST_WAIT = 2;

export interface WritesFirst {
  begin(): () => void;
  yieldToWrites(): Promise<number>;
  stats(): {
    readonly waits: number;
    readonly waitsEndedByBudget: number;
    readonly yieldedMs: number;
  };
  close(): void;
}

export function createWritesFirst(
  options: { readonly maxWaitMs?: number; readonly now?: () => number } = {},
): WritesFirst {
  const maxWaitMs = options.maxWaitMs ?? WRITES_FIRST_MAX_WAIT_MS;
  const now = options.now ?? (() => performance.now());
  let inFlight = 0;
  let closed = false;
  let workingSince: number | undefined;
  let waitingSince = 0;
  let waitEndsAt = 0;
  let waits = 0;
  let waitsEndedByBudget = 0;
  let yieldedMs = 0;
  const waiting = new Set<() => void>();
  const releaseWaiting = (): void => {
    for (const release of waiting) release();
  };
  return {
    begin() {
      inFlight += 1;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        inFlight -= 1;
        if (inFlight === 0) releaseWaiting();
      };
    },
    yieldToWrites() {
      const started = now();
      if (workingSince === undefined) {
        workingSince = started;
        return Promise.resolve(0);
      }
      const budget =
        waiting.size > 0
          ? waitEndsAt - started
          : Math.min(maxWaitMs, WAIT_PER_TIME_SINCE_LAST_WAIT * (started - workingSince));
      if (closed || inFlight === 0 || budget <= 0) return Promise.resolve(0);
      waits += 1;
      if (waiting.size === 0) {
        waitingSince = started;
        waitEndsAt = started + budget;
      }
      return new Promise<number>((resolve) => {
        const release = (): void => {
          clearTimeout(timer);
          waiting.delete(release);
          const ended = now();
          if (waiting.size === 0) {
            yieldedMs += ended - waitingSince;
            workingSince = ended;
          }
          resolve(ended - started);
        };
        const timer = setTimeout(() => {
          waitsEndedByBudget += 1;
          release();
        }, budget);
        timer.unref?.();
        waiting.add(release);
      });
    },
    stats: () => ({ waits, waitsEndedByBudget, yieldedMs: Math.round(yieldedMs) }),
    close() {
      closed = true;
      releaseWaiting();
    },
  };
}
