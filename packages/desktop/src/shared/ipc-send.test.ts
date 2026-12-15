import { describe, expect, test } from 'vitest';
import {
  deliverAfterMainFrameLoad,
  deliverMenuAction,
  type GateableWebContents,
  registerPendingDelivery,
} from './ipc-send.ts';

function makeFakeWebContents() {
  const onceListeners = new Map<string, () => void>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let destroyed = false;
  const wc: GateableWebContents = {
    once(event, listener) {
      onceListeners.set(event, listener);
    },
    send(channel, payload) {
      sent.push({ channel, payload });
    },
    isDestroyed() {
      return destroyed;
    },
  };
  return {
    wc,
    sent,
    hasListener: (event: string) => onceListeners.has(event),
    fire: (event: 'dom-ready' | 'did-finish-load') => onceListeners.get(event)?.(),
    destroy: () => {
      destroyed = true;
    },
  };
}

describe('registerPendingDelivery', () => {
  test('registers a dom-ready listener and does NOT send until the event fires', () => {
    const fake = makeFakeWebContents();
    registerPendingDelivery(fake.wc, 'ok:deep-link', { doc: 'a.md', kind: 'doc' });

    expect(fake.hasListener('dom-ready')).toBe(true);
    expect(fake.sent).toHaveLength(0);

    fake.fire('dom-ready');
    expect(fake.sent).toEqual([{ channel: 'ok:deep-link', payload: { doc: 'a.md', kind: 'doc' } }]);
  });

  test('respects the did-finish-load opt for subscribers that mount after first paint', () => {
    const fake = makeFakeWebContents();
    registerPendingDelivery(
      fake.wc,
      'ok:server-restarted',
      { appRuntime: '1.2.3' },
      { event: 'did-finish-load' },
    );

    expect(fake.hasListener('dom-ready')).toBe(false);
    expect(fake.hasListener('did-finish-load')).toBe(true);
    expect(fake.sent).toHaveLength(0);

    fake.fire('did-finish-load');
    expect(fake.sent).toEqual([
      { channel: 'ok:server-restarted', payload: { appRuntime: '1.2.3' } },
    ]);
  });

  test('skips delivery when the window is destroyed before the readiness event fires', () => {
    const fake = makeFakeWebContents();
    registerPendingDelivery(fake.wc, 'ok:deep-link', { doc: 'a.md', kind: 'doc' });

    fake.destroy();
    fake.fire('dom-ready');
    expect(fake.sent).toHaveLength(0);
  });
});

describe('deliverAfterMainFrameLoad', () => {
  test.each([false, true])(
    'delivers both environment and folder notices only to the target while loading is %s',
    (loading) => {
      const target = makeFakeWebContents();
      const other = makeFakeWebContents();
      const listeners: (() => void)[] = [];
      const wc = {
        ...target.wc,
        isLoadingMainFrame: () => loading,
        once: (_event: 'dom-ready' | 'did-finish-load', callback: () => void) => {
          listeners.push(callback);
        },
      };
      const warning = {
        kind: 'retired-env-vars',
        renames: [
          { kind: 'renamed', retired: 'OK_LOG_LEVEL', replacement: 'OPENKNOWLEDGE_LOG_LEVEL' },
        ],
      } as const;
      const folder = { kind: 'ancestor-promote', ancestorPath: '/notes' } as const;
      deliverAfterMainFrameLoad(wc, 'ok:onboarding:toast', warning);
      deliverAfterMainFrameLoad(wc, 'ok:onboarding:toast', folder);
      expect(target.sent).toHaveLength(loading ? 0 : 2);
      for (const listener of listeners) listener();
      expect(target.sent).toEqual([
        { channel: 'ok:onboarding:toast', payload: warning },
        { channel: 'ok:onboarding:toast', payload: folder },
      ]);
      expect(other.sent).toEqual([]);
    },
  );

  test('does not send a queued notice to a window closed during loading', () => {
    const target = makeFakeWebContents();
    deliverAfterMainFrameLoad(
      { ...target.wc, isLoadingMainFrame: () => true },
      'ok:onboarding:toast',
      { kind: 'ancestor-promote', ancestorPath: '/notes' },
    );
    target.destroy();
    target.fire('did-finish-load');
    expect(target.sent).toEqual([]);
  });
});

describe('deliverMenuAction', () => {
  test('sends a selection-dependent action at once to a loading window, and holds a report request until the load finishes', () => {
    const fake = makeFakeWebContents();
    const loading = { ...fake.wc, isLoadingMainFrame: () => true };
    deliverMenuAction(loading, { action: 'move-to-trash', origin: { launcherBorne: false } });
    deliverMenuAction(loading, { action: 'report-bug', origin: { launcherBorne: false } });
    expect(fake.sent).toEqual([
      {
        channel: 'ok:menu-action',
        payload: { action: 'move-to-trash', origin: { launcherBorne: false } },
      },
    ]);
    fake.fire('did-finish-load');
    expect(fake.sent).toEqual([
      {
        channel: 'ok:menu-action',
        payload: { action: 'move-to-trash', origin: { launcherBorne: false } },
      },
      {
        channel: 'ok:menu-action',
        payload: { action: 'report-bug', origin: { launcherBorne: false } },
      },
    ]);
  });
});
