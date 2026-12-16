import { expect, onTestFinished, test, vi } from 'vitest';
import { cpuTimeGrowth } from './work-growth.vitest.test-helper.ts';

const schedulerTickMicros = 4000;

function threadClockInWholeTicks(readThreadClock: () => NodeJS.CpuUsage, tickMicros: number) {
  return (previous?: NodeJS.CpuUsage): NodeJS.CpuUsage => {
    const { user, system } = readThreadClock();
    const now = { user: Math.floor((user + system) / tickMicros) * tickMicros, system: 0 };
    return previous
      ? { user: now.user - previous.user, system: now.system - previous.system }
      : now;
  };
}

function countLetterA(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 97) count++;
  }
  return count;
}

test('growth of a linear scan reads near its size step when the thread clock advances only in whole scheduler ticks', () => {
  const small = 'ab'.repeat(500);
  const large = 'ab'.repeat(32_000);
  const step = large.length / small.length;
  const wholeTicks = threadClockInWholeTicks(
    process.threadCpuUsage.bind(process),
    schedulerTickMicros,
  );
  const clock = vi.spyOn(process, 'threadCpuUsage').mockImplementation(wholeTicks);
  onTestFinished(() => clock.mockRestore());

  const growth = cpuTimeGrowth(
    () => countLetterA(small),
    () => countLetterA(large),
    Math.round(step),
  );

  expect(growth).toBeGreaterThanOrEqual(step ** 0.5);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
