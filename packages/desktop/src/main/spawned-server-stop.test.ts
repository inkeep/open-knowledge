import { once } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { startHeldIpcChild } from '../../tests/main/held-ipc-child.test-helper.ts';
import { singleFileParentStop } from './spawned-server-stop.ts';
import { heldChildServer } from './window-manager.ts';

describe('single-file parent stop delivery', () => {
  test('sends the private stop to the held Node child', async () => {
    const owned = await startHeldIpcChild();
    expect(owned.readExit()).toBeNull();
    const received = Promise.race([
      once(owned.child, 'message').then(([message]) => message),
      owned.joined.then(() => undefined),
    ]);
    const request = singleFileParentStop(owned.child, () => owned.readExit() !== null);

    await request();

    expect(await received).toEqual({ received: 'openknowledge:single-file:stop' });
    expect(owned.readExit()).toBeNull();
    await owned.release();
  });

  test('a closed native channel on a live held child is a delivery failure, not already-gone', async () => {
    const owned = await startHeldIpcChild();
    await owned.disconnect();
    expect(owned.child.connected).toBe(false);
    expect(owned.readExit()).toBeNull();
    const request = singleFileParentStop(owned.child, () => owned.readExit() !== null);

    await expect(request()).rejects.toMatchObject({
      code: 'ERR_IPC_CHANNEL_CLOSED',
    });

    expect(owned.readExit()).toBeNull();
    await owned.release();
  });

  test('an exited held child is already-gone and receives no native send', async () => {
    const owned = await startHeldIpcChild();
    await owned.release();
    expect(owned.readExit()).toEqual({ code: 0, signal: null });
    const send = vi.spyOn(owned.child, 'send');
    const request = singleFileParentStop(owned.child, () => owned.readExit() !== null);

    await expect(request()).rejects.toMatchObject({ code: 'ESRCH' });

    expect(send).not.toHaveBeenCalled();
  });

  test('an exited real held signal child rejects its stop request through the returned promise', async () => {
    const owned = await startHeldIpcChild();
    await owned.release();
    expect(owned.readExit()).toEqual({ code: 0, signal: null });
    const kill = vi.spyOn(owned.child, 'kill');
    const server = heldChildServer(owned.child, owned.pid, owned.readExit);

    await expect(server.requestStop()).rejects.toMatchObject({ code: 'ESRCH' });

    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(kill.mock.results).toEqual([{ type: 'return', value: false }]);
  });

  test('a native delivery failure reported after held exit is already-gone', async () => {
    const owned = await startHeldIpcChild();
    await owned.disconnect();
    expect(owned.readExit()).toBeNull();
    let nativeError: Error | null | undefined;
    const request = singleFileParentStop(
      {
        send: (message, callback) =>
          owned.child.send(message, (error) => {
            nativeError = error;
            void owned.release().then(() => callback(error), callback);
          }),
      },
      () => owned.readExit() !== null,
    );

    await expect(request()).rejects.toMatchObject({ code: 'ESRCH' });

    expect(nativeError).toMatchObject({ code: 'ERR_IPC_CHANNEL_CLOSED' });
    expect(owned.readExit()).toEqual({ code: 0, signal: null });
  });

  test('a backpressured transport result waits for its delivery callback', async () => {
    let finish: ((error: Error | null) => void) | undefined;
    const messages: string[] = [];
    const request = singleFileParentStop(
      {
        send: (message, callback) => {
          messages.push(message);
          finish = callback;
          return false;
        },
      },
      () => false,
    );
    let delivered = false;
    const pending = request();
    void pending.then(
      () => {
        delivered = true;
      },
      () => {},
    );
    await Promise.resolve();
    expect(messages).toEqual(['openknowledge:single-file:stop']);
    expect(delivered).toBe(false);
    const callback = finish;
    if (callback === undefined) throw new Error('the transport received no stop message');

    callback(null);
    await expect(pending).resolves.toBeUndefined();

    expect(delivered).toBe(true);
  });
});
