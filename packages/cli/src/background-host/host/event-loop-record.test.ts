import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  EVENT_LOOP_GAPS_MESSAGE,
  EVENT_LOOP_SAMPLE_EVERY_MS,
  type EventLoopGapsRecord,
  recordEventLoopGaps,
} from './event-loop-record.ts';

const WINDOW_MS = 60_000;
const HOLD_MS = 10 * EVENT_LOOP_SAMPLE_EVERY_MS;
const HISTOGRAM_RELATIVE_PRECISION = 0.001;
const RECORD_ROUNDING_MS = 0.05;

function elapsedMs(since: bigint): number {
  return Number(process.hrtime.bigint() - since) / 1e6;
}

function holdThread(ms: number): void {
  const startedAt = process.hrtime.bigint();
  while (elapsedMs(startedAt) < ms) {}
}

function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextCheckPhase(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function afterATimersPhase(): Promise<void> {
  await nextCheckPhase();
  await nextCheckPhase();
}

function startRecording() {
  const records: { fields: EventLoopGapsRecord; message: string }[] = [];
  const recording = recordEventLoopGaps({
    intervalMs: WINDOW_MS,
    event: (fields, message) => records.push({ fields, message }),
  });
  onTestFinished(() => recording.stop());
  return { records, recording };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test('a hold of the thread shows as the longest gap of the window it falls in, and the next window starts without it', async () => {
  const { records } = startRecording();
  await realDelay(2 * EVENT_LOOP_SAMPLE_EVERY_MS);
  await afterATimersPhase();

  holdThread(HOLD_MS);
  await afterATimersPhase();
  const firstWindowClosedAt = process.hrtime.bigint();
  vi.advanceTimersByTime(WINDOW_MS);
  await realDelay(2 * EVENT_LOOP_SAMPLE_EVERY_MS);
  await afterATimersPhase();
  vi.advanceTimersByTime(WINDOW_MS);
  const secondWindowSpanMs = elapsedMs(firstWindowClosedAt);

  expect(records.map(({ message }) => message)).toEqual([
    EVENT_LOOP_GAPS_MESSAGE,
    EVENT_LOOP_GAPS_MESSAGE,
  ]);
  const [first, second] = records.map(({ fields }) => fields);
  expect(first).toEqual({
    event: 'background-host.event-loop-gaps',
    windowMs: WINDOW_MS,
    sampleEveryMs: EVENT_LOOP_SAMPLE_EVERY_MS,
    maxGapMs: expect.any(Number),
    p50GapMs: expect.any(Number),
    p99GapMs: expect.any(Number),
  });
  expect(first?.maxGapMs).toBeGreaterThanOrEqual(HOLD_MS);
  expect(second?.windowMs).toBe(WINDOW_MS);
  expect(second?.maxGapMs).toBeLessThanOrEqual(
    secondWindowSpanMs * (1 + HISTOGRAM_RELATIVE_PRECISION) + RECORD_ROUNDING_MS,
  );
});

test('no record is written once the recording stops', () => {
  const { records, recording } = startRecording();
  vi.advanceTimersByTime(WINDOW_MS);
  expect(records).toHaveLength(1);

  recording.stop();
  vi.advanceTimersByTime(3 * WINDOW_MS);

  expect(records).toHaveLength(1);
});
