import type {
  LocalEndpointSource,
  OkDesktopBridge,
  WindowTarget,
  WindowTargetDelivery,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import { installDesktopBridgeStandIn } from './desktop-bridge-stand-in.test-helper';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function member<Name extends keyof OkDesktopBridge>(
  name: Name,
): NonNullable<OkDesktopBridge[Name]> {
  const value = window.okDesktop?.[name];
  if (value === undefined || value === null) throw new Error(`the page sees no ${name} member`);
  return value;
}

const cloudTarget: WindowTarget = {
  kind: 'brain',
  brain: {
    host: 'cloud',
    server: issued(parseCloudServer('https://app.example')),
    brainId: issued(parseCloudBrainId(BRAIN_ID)),
  },
  destination: { kind: 'thread', thread: 't1' },
};

describe('the desktop bridge stand-in', () => {
  test.each(['main', 'lone-file', 'note', 'terminal'] as const)(
    'presents the page as a %s window',
    (windowKind) => {
      installDesktopBridgeStandIn({ windowKind });

      expect(member('windowKind')).toBe(windowKind);
    },
  );

  test('answers as the test states, and records what the page asked', async () => {
    const brainId = issued(parseDeviceBrainId(BRAIN_ID));
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { open: () => ({ kind: 'ready', origin: 'http://127.0.0.1:52011' }) },
    });

    await expect(member('localBrains').open({ waiterId: 'w1', brainId })).resolves.toEqual({
      kind: 'ready',
      origin: 'http://127.0.0.1:52011',
    });
    await member('localBrains').leave({ waiterId: 'w1' });

    expect(standIn.requests.open).toEqual([{ waiterId: 'w1', brainId }]);
    expect(standIn.requests.leave).toEqual([{ waiterId: 'w1' }]);
  });

  test('refuses a request the test gave no answer for, and names it', async () => {
    installDesktopBridgeStandIn({ windowKind: 'main' });

    await expect(member('account').signOut()).rejects.toThrow('account.signOut');
  });

  test('hands the start target once, as main does', async () => {
    const standIn = installDesktopBridgeStandIn({ windowKind: 'main', startTarget: cloudTarget });

    await expect(member('landing').takeStartTarget()).resolves.toEqual(cloudTarget);
    await expect(member('landing').takeStartTarget()).resolves.toBeNull();
    expect(standIn.requests.startTargetTaken).toBe(2);
  });

  test('passes the targets and open events the test sends to the page’s subscribers', () => {
    const standIn = installDesktopBridgeStandIn({ windowKind: 'main' });
    const handed: WindowTargetDelivery[] = [];
    const stop = member('landing').onTarget((delivery) => handed.push(delivery));
    const events: unknown[] = [];
    member('localBrains').onOpenEvent((event) => events.push(event));

    standIn.sendTarget(cloudTarget);
    stop();
    standIn.sendTarget(cloudTarget);
    standIn.sendOpenEvent({ kind: 'importing', waiterId: 'w2', folder: '/Users/someone/Notes' });

    expect(handed).toEqual([{ target: cloudTarget, delivery: 1 }]);
    expect(events).toEqual([{ kind: 'importing', waiterId: 'w2', folder: '/Users/someone/Notes' }]);
  });

  test('gives the page the value of the endpoint source the test hands it, and its changes', () => {
    const value = {
      state: 'available',
      endpoint: {
        origin: 'https://127.0.0.1:50443',
        capability: 'a'.repeat(43),
        offersStartAtLogin: true,
      },
    } as const;
    const listeners = new Set<() => void>();
    const source: LocalEndpointSource = {
      current: () => value,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    installDesktopBridgeStandIn({ windowKind: 'main', localEndpoint: source });
    let told = 0;
    member('shellWindow').localEndpoint.subscribe(() => {
      told += 1;
    });

    for (const listener of listeners) listener();

    expect(member('shellWindow').localEndpoint.current()).toEqual(value);
    expect(told).toBe(1);
  });

  test('hands the page a new copy of the endpoint’s value on each read, as the bridge does', () => {
    const value = { state: 'none-yet' } as const;
    installDesktopBridgeStandIn({
      windowKind: 'main',
      localEndpoint: { current: () => value, subscribe: () => () => {} },
    });
    const source = member('shellWindow').localEndpoint;

    const first = source.current();
    const second = source.current();

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(first).not.toBe(value);
  });

  test('without an endpoint source, the endpoint has no value yet', () => {
    installDesktopBridgeStandIn({ windowKind: 'terminal' });

    expect(member('shellWindow').localEndpoint.current()).toEqual({ state: 'none-yet' });
  });
});
