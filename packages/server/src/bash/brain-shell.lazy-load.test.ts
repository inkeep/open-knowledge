import { afterEach, expect, test, vi } from 'vitest';

vi.mock('just-bash/browser', () => {
  throw new Error('shell chunk unavailable');
});

afterEach(() => {
  vi.useRealTimers();
});

test('a shell that fails to load leaves no deadline timer and no listener on the caller signal', async () => {
  vi.useFakeTimers();
  const { runBrainCommand } = await import('./brain-shell.ts');
  const signal = new AbortController().signal;
  const addEventListener = vi.spyOn(signal, 'addEventListener');

  await expect(
    runBrainCommand({
      store: {} as Parameters<typeof runBrainCommand>[0]['store'],
      command: 'echo hi',
      signal,
    }),
  ).rejects.toThrow();

  expect(vi.getTimerCount()).toBe(0);
  expect(addEventListener).not.toHaveBeenCalled();
});
