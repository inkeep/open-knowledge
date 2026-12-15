import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { worker } from './worker.test-helper.ts';

test('the repaired fork delivers and cancels frames and fires a timeout', async () => {
  expect(worker.repairs).toEqual([
    {
      phase: 'entry-repaired',
      previous: fileURLToPath(new URL('./05-frame-stub.fixture.ts', import.meta.url))
        .split(sep)
        .join('/'),
      keys: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    },
  ]);
  expect(vi.isFakeTimers()).toBe(false);
  const cancelled = vi.fn();
  cancelAnimationFrame(requestAnimationFrame(cancelled));
  await expect(new Promise<number>(requestAnimationFrame)).resolves.toEqual(expect.any(Number));
  await expect(new Promise((resolve) => setTimeout(resolve, 0, 'delivered'))).resolves.toBe(
    'delivered',
  );
  expect(cancelled).not.toHaveBeenCalled();
});

test('ordinary global cleanup leaves the repaired frame scheduler installed', () => {
  const frame = requestAnimationFrame;
  vi.stubGlobal('localStorage', {});
  vi.unstubAllGlobals();
  expect(requestAnimationFrame).toBe(frame);
});
