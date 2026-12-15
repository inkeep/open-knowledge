import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  CollaborationLifecycle,
  type CollaborationLifecycleOwner,
} from './collaboration-lifecycle';

function createOwner(overrides: Partial<CollaborationLifecycleOwner> = {}) {
  return {
    prepareSuspend: vi.fn(() => true),
    canSuspend: vi.fn(() => true),
    suspend: vi.fn(() => {}),
    resume: vi.fn(() => {}),
    onError: vi.fn(() => {}),
    ...overrides,
  } satisfies CollaborationLifecycleOwner;
}

describe('CollaborationLifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('supports browser timers that require the global receiver', async () => {
    const browserSetTimeout = new Proxy(setTimeout, {
      apply(target, receiver, args) {
        if (receiver !== globalThis) throw new TypeError('Illegal invocation');
        return Reflect.apply(target, receiver, args);
      },
    });
    const browserClearTimeout = new Proxy(clearTimeout, {
      apply(target, receiver, args) {
        if (receiver !== globalThis) throw new TypeError('Illegal invocation');
        return Reflect.apply(target, receiver, args);
      },
    });
    const lifecycle = new CollaborationLifecycle({
      setTimeoutFn: browserSetTimeout,
      clearTimeoutFn: browserClearTimeout,
    });
    lifecycle.register(createOwner());
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    lifecycle.setHidden(false);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lifecycle.isSuspended).toBe(true);
  });

  test('keeps visible windows live without an idle timer', async () => {
    const lifecycle = new CollaborationLifecycle();
    const owner = createOwner();
    lifecycle.register(owner);
    lifecycle.setEnabled(true);

    await vi.advanceTimersByTimeAsync(120_000);

    expect(owner.prepareSuspend).not.toHaveBeenCalled();
    expect(owner.suspend).not.toHaveBeenCalled();
    expect(lifecycle.getSnapshot()).toEqual({ enabled: true, hidden: false, suspended: false });
  });

  test('warms up on hide and requires a fresh barrier after the grace period', async () => {
    const lifecycle = new CollaborationLifecycle();
    const owner = createOwner();
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);

    expect(owner.prepareSuspend).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(owner.suspend).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(2);
    expect(owner.canSuspend).toHaveBeenCalledTimes(1);
    expect(owner.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.isSuspended).toBe(true);
  });

  test('cancels a hidden grace period when the window returns', async () => {
    const lifecycle = new CollaborationLifecycle();
    const owner = createOwner();
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    lifecycle.setHidden(false);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(owner.suspend).not.toHaveBeenCalled();
    expect(lifecycle.isSuspended).toBe(false);
  });

  test('ignores a late barrier after foregrounding', async () => {
    const barrier = Promise.withResolvers<boolean>();
    const lifecycle = new CollaborationLifecycle();
    const owner = createOwner({ prepareSuspend: vi.fn(() => barrier.promise) });
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);

    await vi.advanceTimersByTimeAsync(60_000);
    lifecycle.setHidden(false);
    barrier.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(owner.suspend).not.toHaveBeenCalled();
    expect(lifecycle.isSuspended).toBe(false);
  });

  test('does not suspend any owner when a final writable check fails', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const ready = createOwner();
    const writable = createOwner({ canSuspend: vi.fn(() => false) });
    lifecycle.register(ready, 0);
    lifecycle.register(writable);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);

    await vi.advanceTimersByTimeAsync(1);

    expect(ready.suspend).not.toHaveBeenCalled();
    expect(writable.suspend).not.toHaveBeenCalled();
    expect(lifecycle.isSuspended).toBe(false);
  });

  test('suspends an owner registered while suspended without reopening prior owners', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const system = createOwner();
    lifecycle.register(system, 0);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(system.suspend).toHaveBeenCalledTimes(1);

    const document = createOwner();
    lifecycle.register(document);
    await vi.advanceTimersByTimeAsync(0);

    expect(system.resume).not.toHaveBeenCalled();
    expect(system.suspend).toHaveBeenCalledTimes(1);
    expect(document.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.isSuspended).toBe(true);
  });

  test('suspends every owner registered synchronously while already suspended', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const system = createOwner();
    lifecycle.register(system, 0);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);

    const first = createOwner();
    const second = createOwner();
    lifecycle.register(first);
    lifecycle.register(second);
    await vi.advanceTimersByTimeAsync(0);

    expect(system.resume).not.toHaveBeenCalled();
    expect(first.suspend).toHaveBeenCalledTimes(1);
    expect(second.suspend).toHaveBeenCalledTimes(1);
  });

  test('suspends an owner registered after an initially hidden empty lifecycle reaches grace', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    lifecycle.setHidden(true);
    lifecycle.setEnabled(true);
    await vi.advanceTimersByTimeAsync(1);

    const owner = createOwner();
    lifecycle.register(owner);
    await vi.advanceTimersByTimeAsync(0);

    expect(owner.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.isSuspended).toBe(true);
  });

  test('does not let registration bypass an active hidden grace period', async () => {
    const lifecycle = new CollaborationLifecycle();
    const first = createOwner();
    lifecycle.register(first);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    const second = createOwner();
    lifecycle.register(second);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(first.suspend).not.toHaveBeenCalled();
    expect(second.suspend).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(first.suspend).toHaveBeenCalledTimes(1);
    expect(second.suspend).toHaveBeenCalledTimes(1);
  });

  test('resumes owners and disables future suspension when the rollout is disabled', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const owner = createOwner();
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);

    lifecycle.setEnabled(false);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(owner.resume).toHaveBeenCalledTimes(1);
    expect(owner.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.getSnapshot()).toEqual({ enabled: false, hidden: true, suspended: false });
  });

  test('tells owners whether they are suspended for a hidden window or on request', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const owner = createOwner();
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.suspend).toHaveBeenLastCalledWith('hidden');

    lifecycle.setHidden(false);
    lifecycle.suspendNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.suspend).toHaveBeenLastCalledWith('requested');
  });

  test('a request while suspended for a hidden window suspends again only the owners it suspended', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const system = createOwner();
    lifecycle.register(system, 0);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    const declined = createOwner({ prepareSuspend: vi.fn(() => false) });
    lifecycle.register(declined);
    await vi.advanceTimersByTimeAsync(0);

    lifecycle.suspendNow();
    lifecycle.suspendNow();

    expect(system.suspend.mock.calls).toEqual([['hidden'], ['requested']]);
    expect(declined.suspend).not.toHaveBeenCalled();
    expect(lifecycle.isSuspended).toBe(true);
  });

  test('an explicit save signal retries a refused suspension immediately', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const owner = createOwner({ canSuspend: vi.fn(() => false) });
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.suspend).not.toHaveBeenCalled();

    (owner.canSuspend as ReturnType<typeof vi.fn>).mockReturnValue(true);
    lifecycle.retry();
    await vi.advanceTimersByTimeAsync(0);

    expect(owner.suspend).toHaveBeenCalledTimes(1);
  });

  test('retries a vetoed or refused suspension with backoff while the tab stays hidden', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const prepared = [false, false, true];
    const owner = createOwner({
      prepareSuspend: vi.fn(() => prepared.shift() ?? true),
      canSuspend: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
    });
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(owner.suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(owner.suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.isSuspended).toBe(true);
    expect(warned.mock.calls.map(([, detail]) => (detail as { reason: string }).reason)).toEqual([
      'not-prepared',
      'cannot-suspend',
    ]);
    warned.mockRestore();
  });

  test('after five quick retries a refused suspension keeps retrying at a slow, jittered pace until it succeeds', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    let ready = false;
    const owner = createOwner({ prepareSuspend: vi.fn(() => ready) });
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(31_001);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(8);
    random.mockReturnValue(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(9);
    expect(
      warned.mock.calls.filter(
        ([message]) =>
          message === '[collaboration-lifecycle] suspension still refused; retrying slowly',
      ),
    ).toHaveLength(1);
    ready = true;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(owner.suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.isSuspended).toBe(true);
    random.mockRestore();
    warned.mockRestore();
  });

  test('each hidden period restarts the quick retries, which the pre-grace check does not spend', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let ready = false;
    const owner = createOwner({ prepareSuspend: vi.fn(() => ready) });
    lifecycle.register(owner);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(31_001);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(7);
    lifecycle.setHidden(false);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(owner.prepareSuspend).toHaveBeenCalledTimes(10);
    ready = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(owner.suspend).toHaveBeenCalledTimes(1);
    expect(lifecycle.isSuspended).toBe(true);
    warned.mockRestore();
  });
});
