import { expect, test, vi } from 'vitest';
import { runBrainMcp } from './run.ts';

const launch = vi.hoisted(() => ({ start: vi.fn(), fail: vi.fn() }));

vi.mock('./early-handshake.ts', () => ({ takeEarlyStdio: () => launch }));
vi.mock('./pipe.ts', () => {
  throw new Error('the Cloud pipe could not load');
});

test('a Cloud launch whose pipe fails to load after the early handshake hands that failure to the early server', async () => {
  const failure = await runBrainMcp({ startupCwd: process.cwd() }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(launch.fail).toHaveBeenCalledExactlyOnceWith(failure);
  expect(launch.start).not.toHaveBeenCalled();
});
