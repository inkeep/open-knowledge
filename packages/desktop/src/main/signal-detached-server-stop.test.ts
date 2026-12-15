import { EventEmitter } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { heldChildServer, type SpawnedServer, signalDetachedServerStop } from './window-manager.ts';

function child(
  pid: number,
  signal: (signal: NodeJS.Signals) => void,
  exit: ReturnType<SpawnedServer['readExit']> = null,
): SpawnedServer {
  const held = Object.assign(new EventEmitter(), {
    kill: (requested: NodeJS.Signals) => {
      signal(requested);
      return true;
    },
  });
  return heldChildServer(held, pid, () => exit);
}

describe('signalDetachedServerStop (before-quit-for-update teardown)', () => {
  test('sends SIGTERM to every running detached server through its child', () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    const signalled = signalDetachedServerStop([
      ['/proj/a', child(101, (signal) => signals.push([101, signal]))],
      ['/proj/b', child(202, (signal) => signals.push([202, signal]))],
    ]);
    expect(signalled).toBe(2);
    expect(signals).toEqual([
      [101, 'SIGTERM'],
      [202, 'SIGTERM'],
    ]);
  });

  test('skips a server whose child has exited, so its pid is never signalled', () => {
    const signal = vi.fn();
    const log = { warn: vi.fn((_o: object, _m: string) => {}) };
    const signalled = signalDetachedServerStop(
      [['/proj/gone', child(303, signal, { code: 0, signal: null })]],
      log,
    );
    expect(signalled).toBe(0);
    expect(signal).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('logs but never throws on a signal failure, and continues to later servers', () => {
    const later = vi.fn();
    const log = { warn: vi.fn((_o: object, _m: string) => {}) };
    const signalled = signalDetachedServerStop(
      [
        [
          '/proj/locked',
          child(404, () => {
            const err = new Error('operation not permitted') as NodeJS.ErrnoException;
            err.code = 'EPERM';
            throw err;
          }),
        ],
        ['/proj/ok', child(505, later)],
      ],
      log,
    );
    expect(signalled).toBe(1);
    expect(later).toHaveBeenCalledWith('SIGTERM');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toMatchObject({
      event: 'update-install-server-stop-failed',
      code: 'EPERM',
      pid: 404,
      projectPath: '/proj/locked',
    });
  });

  test('the Promise stop producer rejects the original unit-model EPERM delivery error', async () => {
    const failure = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const server = child(606, () => {
      throw failure;
    });

    await expect(server.requestStop()).rejects.toBe(failure);
  });

  test('no entries (already drained — e.g. the Relaunch-now path) is a clean no-op', () => {
    expect(signalDetachedServerStop([])).toBe(0);
  });
});
