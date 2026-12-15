import { expect, test, vi } from 'vitest';

test('a later fake clock advances without using the retired scheduler', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const delivered = vi.fn();
  setTimeout(delivered, 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(delivered).toHaveBeenCalledOnce();
});
