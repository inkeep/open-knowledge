import { onTestFinished } from 'vitest';

type FakeTimeoutClock = {
  setTimeout: typeof setTimeout;
  timerHeap?: { timers: readonly { id: number }[] };
};

export function trackFakeTimeoutOrigins(): () => string | undefined {
  const clock = (setTimeout as typeof setTimeout & { clock: FakeTimeoutClock }).clock;
  const schedule = clock.setTimeout;
  const origins = new Map<number, Error>();
  clock.setTimeout = Object.assign((...args: Parameters<typeof setTimeout>) => {
    const timer = schedule(...args);
    origins.set(Number(timer), new Error('Fake timeout created here'));
    return timer;
  }, schedule);
  onTestFinished(() => {
    clock.setTimeout = schedule;
  });
  return () => {
    const pending = clock.timerHeap?.timers ?? [];
    if (pending.length === 0) return undefined;
    return [
      'Pending fake timeout origins:',
      ...pending.map(
        ({ id }) => `Timeout ${id}\n${origins.get(id)?.stack ?? 'Creation origin unavailable'}`,
      ),
    ].join('\n\n');
  };
}
