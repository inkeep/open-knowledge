import { channel } from 'node:diagnostics_channel';
import { expect, test, vi } from 'vitest';
import { worker } from './worker.test-helper.ts';

test('a file leaves a frame stub over its fake clock', () => {
  channel('openknowledge.shared-worker-timers').subscribe((event) => worker.repairs.push(event));
  const frame = requestAnimationFrame;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  expect(requestAnimationFrame).not.toBe(frame);
  vi.stubGlobal('requestAnimationFrame', () => 0);
});
