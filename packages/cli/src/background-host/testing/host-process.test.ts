import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { trackFakeTimeoutOrigins } from '../../../tests/integration/_helpers/fake-timeout-origins.test-helper.ts';
import { createHostHome, type HostHome, startHostProcess } from './host-process.test-helper.ts';

const spawn = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn,
}));

let home: HostHome;

beforeEach(() => {
  home = createHostHome();
  spawn.mockReturnValue(
    Object.assign(new EventEmitter(), {
      stderr: new PassThrough(),
      exitCode: null,
    }),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  home.remove();
  spawn.mockReset();
});

test('cancels a losing readiness poll when its race finishes', async () => {
  const pendingOrigins = trackFakeTimeoutOrigins();
  const controller = new AbortController();
  const reason = new Error('confirmation race settled');
  onTestFinished(() => controller.abort(reason));
  const host = startHostProcess(home);
  const losing = host.confirmed(undefined, controller.signal);
  void losing.catch(() => undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(vi.getTimerCount()).toBe(1);
  expect(pendingOrigins()).toContain('host-process.test-helper.ts');
  const winner = await Promise.any([Promise.resolve('other entrant'), losing]);
  expect(winner).toBe('other entrant');
  controller.abort(reason);
  expect(vi.getTimerCount(), pendingOrigins()).toBe(0);
  await expect(losing).rejects.toBe(reason);
  expect(pendingOrigins()).toBeUndefined();
});

test('does not start polling for an already-cancelled caller', async () => {
  const controller = new AbortController();
  const reason = new Error('caller already finished');
  controller.abort(reason);
  const host = startHostProcess(home);
  const pending = host.confirmed(undefined, controller.signal);
  void pending.catch(() => undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(vi.getTimerCount()).toBe(0);
  await expect(pending).rejects.toBe(reason);
});

test('stops when its caller cancels during an owner probe', async () => {
  const controller = new AbortController();
  const reason = new Error('caller finished during probe');
  onTestFinished(() => controller.abort(reason));
  const host = startHostProcess(home);
  const pending = host.confirmed(undefined, controller.signal);
  void pending.catch(() => undefined);
  expect(vi.getTimerCount()).toBe(0);
  controller.abort(reason);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(vi.getTimerCount()).toBe(0);
  await expect(pending).rejects.toBe(reason);
});
