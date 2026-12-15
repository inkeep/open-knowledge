import { EventEmitter } from 'node:events';
import type { OkUpdateRelaunchBlockedReason } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test, vi } from 'vitest';
import { createUpdatePreparation } from './update-preparation.ts';

function fixture() {
  let selected = true;
  const blocked = vi.fn();
  const postponeQuit = vi.fn(() => false);
  const unexpectedFailure = vi.fn();
  const restore = vi.fn();
  const quit = vi.fn();
  const later: Array<() => void> = [];
  const prepare = vi.fn(async (): Promise<OkUpdateRelaunchBlockedReason | undefined> => undefined);
  const gate = createUpdatePreparation({
    selected: () => selected,
    postponeQuit,
    unexpectedFailure,
    prepare,
    restore,
    blocked,
    defer: (callback) => later.push(callback),
    quit,
  });
  const app = new EventEmitter();
  app.prependListener('before-quit', gate.beforeQuit);
  const cleanup = vi.fn();
  app.on('before-quit', (event) => {
    if (!event.defaultPrevented) cleanup();
  });
  const requestQuit = () => {
    const event = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    app.emit('before-quit', event);
    return event;
  };
  return {
    gate,
    postponeQuit,
    unexpectedFailure,
    prepare,
    restore,
    quit,
    blocked,
    later,
    cleanup,
    requestQuit,
    ordinary: () => {
      selected = false;
    },
  };
}

test('ordinary quit passes through without stopping Cloud sync', () => {
  const rig = fixture();
  rig.ordinary();
  expect(rig.requestQuit().defaultPrevented).toBe(false);
  expect(rig.prepare).not.toHaveBeenCalled();
  expect(rig.cleanup).toHaveBeenCalledOnce();
});

test('refused automatic installation preserves before-quit consumers and permits a fresh attempt', async () => {
  const rig = fixture();
  rig.prepare.mockResolvedValueOnce('cloud-recovery-held');
  expect(rig.requestQuit().defaultPrevented).toBe(true);
  rig.requestQuit();
  await vi.waitFor(() => expect(rig.blocked).toHaveBeenCalledWith('cloud-recovery-held'));
  expect(rig.prepare).toHaveBeenCalledOnce();
  expect(rig.cleanup).not.toHaveBeenCalled();
  expect(rig.quit).not.toHaveBeenCalled();
  rig.requestQuit();
  await vi.waitFor(() => expect(rig.later).toHaveLength(1));
  rig.later[0]?.();
  expect(rig.quit).toHaveBeenCalledOnce();
  expect(rig.requestQuit().defaultPrevented).toBe(false);
});

test('cancelling a prepared quit restores Cloud sync and requires fresh preparation', async () => {
  const rig = fixture();
  expect(await rig.gate.prepare()).toBeUndefined();
  expect(rig.requestQuit().defaultPrevented).toBe(false);
  rig.gate.cancel();
  expect(rig.restore).toHaveBeenCalledOnce();
  rig.prepare.mockResolvedValueOnce('cloud-recovery-held');
  expect(rig.requestQuit().defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(rig.blocked).toHaveBeenCalledOnce());
  expect(rig.prepare).toHaveBeenCalledTimes(2);
});

test('an obsolete preparation cannot resume quit after cancellation', async () => {
  const rig = fixture();
  const pending = Promise.withResolvers<OkUpdateRelaunchBlockedReason | undefined>();
  rig.prepare.mockReturnValueOnce(pending.promise);
  rig.requestQuit();
  rig.gate.cancel();
  pending.resolve(undefined);
  await pending.promise;
  await vi.waitFor(() => expect(rig.restore).toHaveBeenCalledTimes(2));
  expect(rig.later).toHaveLength(0);
  expect(rig.quit).not.toHaveBeenCalled();
});

test('cancellation also invalidates a scheduled successful quit continuation', async () => {
  const rig = fixture();
  rig.requestQuit();
  await vi.waitFor(() => expect(rig.later).toHaveLength(1));
  rig.gate.cancel();
  rig.later[0]?.();
  expect(rig.quit).not.toHaveBeenCalled();
});

test('unexpected preparation failure leaves the app running with a finite reason', async () => {
  const rig = fixture();
  rig.prepare.mockRejectedValueOnce(new Error('synthetic private detail'));
  rig.requestQuit();
  await vi.waitFor(() => expect(rig.blocked).toHaveBeenCalledWith('cloud-drain-incomplete'));
  expect(rig.unexpectedFailure).toHaveBeenCalledOnce();
  expect(rig.cleanup).not.toHaveBeenCalled();
  expect(rig.quit).not.toHaveBeenCalled();
});

test('a new attempt waits for cancelled preparation to settle before it can certify another quit', async () => {
  const rig = fixture();
  const pending = Promise.withResolvers<OkUpdateRelaunchBlockedReason | undefined>();
  rig.prepare.mockReturnValueOnce(pending.promise);
  const old = rig.gate.prepare();
  rig.gate.cancel();
  const overlapping = rig.gate.prepare();
  expect(rig.prepare).toHaveBeenCalledOnce();
  pending.resolve(undefined);
  expect(await old).toBe('cloud-drain-incomplete');
  expect(await overlapping).toBe('cloud-drain-incomplete');
  expect(await rig.gate.prepare()).toBeUndefined();
  expect(rig.prepare).toHaveBeenCalledTimes(2);
});

test('an install receipt remains invalid after cancellation and a newer successful preparation', async () => {
  const rig = fixture();
  await rig.gate.prepare();
  const old = rig.gate.capture();
  expect(old()).toBe(true);
  rig.gate.cancel();
  expect(old()).toBe(false);
  await rig.gate.prepare();
  expect(old()).toBe(false);
  expect(rig.gate.capture()()).toBe(true);
});

test('a refused suppressible quit postpones installation and then permits ordinary exit', async () => {
  const rig = fixture();
  rig.prepare.mockResolvedValueOnce('cloud-recovery-held');
  rig.postponeQuit.mockImplementationOnce(() => {
    rig.ordinary();
    return true;
  });
  expect(rig.requestQuit().defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(rig.later).toHaveLength(1));
  expect(rig.blocked).not.toHaveBeenCalled();
  expect(rig.restore).toHaveBeenCalledOnce();
  expect(rig.cleanup).not.toHaveBeenCalled();
  rig.later[0]?.();
  expect(rig.quit).toHaveBeenCalledOnce();
  expect(rig.requestQuit().defaultPrevented).toBe(false);
  expect(rig.cleanup).toHaveBeenCalledOnce();
});

test('a quit hands the build to the installer after Cloud sync stops and before quitting', async () => {
  const order: string[] = [];
  const quit = vi.fn(() => order.push('quit'));
  const later: Array<() => void> = [];
  const gate = createUpdatePreparation({
    selected: () => true,
    postponeQuit: () => false,
    unexpectedFailure: vi.fn(),
    prepare: async () => {
      order.push('prepare');
      return undefined;
    },
    handOffBeforeQuit: async () => {
      order.push('hand-off');
    },
    restore: vi.fn(),
    blocked: vi.fn(),
    defer: (callback) => later.push(callback),
    quit,
  });
  gate.beforeQuit({ defaultPrevented: false, preventDefault() {} });
  await vi.waitFor(() => expect(later).toHaveLength(1));
  later[0]?.();
  expect(order).toEqual(['prepare', 'hand-off', 'quit']);
});

test('a failed installer handoff still lets the app quit', async () => {
  const quit = vi.fn();
  const later: Array<() => void> = [];
  const gate = createUpdatePreparation({
    selected: () => true,
    postponeQuit: () => false,
    unexpectedFailure: vi.fn(),
    prepare: async () => undefined,
    handOffBeforeQuit: () => Promise.reject(new Error('installer unavailable')),
    restore: vi.fn(),
    blocked: vi.fn(),
    defer: (callback) => later.push(callback),
    quit,
  });
  gate.beforeQuit({ defaultPrevented: false, preventDefault() {} });
  await vi.waitFor(() => expect(later).toHaveLength(1));
  later[0]?.();
  expect(quit).toHaveBeenCalledOnce();
});
