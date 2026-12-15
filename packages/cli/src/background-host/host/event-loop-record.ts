import { monitorEventLoopDelay } from 'node:perf_hooks';

export const EVENT_LOOP_SAMPLE_EVERY_MS = 20;
export const EVENT_LOOP_GAPS_MESSAGE =
  'event loop gaps measured between samples taken every sampleEveryMs; an idle loop reads about sampleEveryMs';

export interface EventLoopGapsRecord {
  readonly event: 'background-host.event-loop-gaps';
  readonly windowMs: number;
  readonly sampleEveryMs: number;
  readonly maxGapMs: number;
  readonly p50GapMs: number;
  readonly p99GapMs: number;
}

const NANOS_PER_TENTH_MS = 1e5;

function tenthsOfMs(nanos: number): number {
  return Math.round(nanos / NANOS_PER_TENTH_MS) / 10;
}

export function recordEventLoopGaps(options: {
  readonly intervalMs: number;
  readonly event: (fields: EventLoopGapsRecord, message: string) => void;
}): { stop(): void } {
  const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_SAMPLE_EVERY_MS });
  histogram.enable();
  let windowStartedAt = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    options.event(
      {
        event: 'background-host.event-loop-gaps',
        windowMs: Math.round(now - windowStartedAt),
        sampleEveryMs: EVENT_LOOP_SAMPLE_EVERY_MS,
        maxGapMs: tenthsOfMs(histogram.max),
        p50GapMs: tenthsOfMs(histogram.percentile(50)),
        p99GapMs: tenthsOfMs(histogram.percentile(99)),
      },
      EVENT_LOOP_GAPS_MESSAGE,
    );
    histogram.reset();
    windowStartedAt = now;
  }, options.intervalMs);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      histogram.disable();
    },
  };
}
