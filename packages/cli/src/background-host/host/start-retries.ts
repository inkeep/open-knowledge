export const START_RETRY_WAITS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];

export type StartStepName = 'sign-in-listener' | 'brain-naming' | 'usual-port';

export type StartStepOutcome = 'done' | 'passed-over';

export interface StartStep {
  readonly name: StartStepName;
  attempt(): Promise<StartStepOutcome>;
}

export interface StartRetryEvent {
  readonly event: 'background-host.start-step.done';
  readonly step: StartStepName;
  readonly retries: number;
}

export interface StartRetries {
  add(step: StartStep): void;
  begin(): void;
  close(): Promise<void>;
}

export function createStartRetries(options: {
  readonly event: (fields: StartRetryEvent, message: string) => void;
}): StartRetries {
  const waiting = new Map<StartStep, number>();
  const running = new Map<StartStep, Promise<void>>();
  let begun = false;
  let closed = false;
  let retried = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = () => {
    if (!begun || closed || timer !== undefined || waiting.size === 0) return;
    const wait = START_RETRY_WAITS_MS[Math.min(retried, START_RETRY_WAITS_MS.length - 1)];
    timer = setTimeout(retry, wait);
    timer.unref();
  };

  const settled = (step: StartStep, outcome: StartStepOutcome, retries: number) => {
    if (outcome === 'passed-over') return;
    waiting.delete(step);
    options.event(
      { event: 'background-host.start-step.done', step: step.name, retries },
      `${step.name} passed over at start is ready after ${retries} ${retries === 1 ? 'retry' : 'retries'}`,
    );
    if (waiting.size > 0) return;
    clearTimeout(timer);
    timer = undefined;
    retried = 0;
  };

  const retry = () => {
    timer = undefined;
    retried += 1;
    for (const [step, retries] of waiting) {
      if (running.has(step)) continue;
      waiting.set(step, retries + 1);
      const attempt = step
        .attempt()
        .then((outcome) => settled(step, outcome, retries + 1))
        .finally(() => running.delete(step));
      running.set(step, attempt);
    }
    arm();
  };

  return {
    add(step) {
      if (waiting.has(step)) return;
      waiting.set(step, 0);
      arm();
    },
    begin() {
      begun = true;
      arm();
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      await Promise.all(running.values());
    },
  };
}
