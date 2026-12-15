/** Runs under the jsdom substrate (precedent #no-new-jsdom-tests). */

import type { KeepaliveHandle, KeepaliveOptions } from '@inkeep/openknowledge-core/keepalive';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { type UseServerKeepaliveOptions, useServerKeepalive } from './use-server-keepalive';

const ASYNC_EFFECT_TIMEOUT_MS = 1000;

interface FakeKeepalive {
  start: (opts: KeepaliveOptions) => KeepaliveHandle;
  readonly calls: ReadonlyArray<KeepaliveOptions>;
  closeCount: () => number;
}

function makeFakeKeepalive(): FakeKeepalive {
  const calls: KeepaliveOptions[] = [];
  let closed = 0;
  const handle: KeepaliveHandle = {
    close: () => {
      closed += 1;
    },
    isConnected: () => false,
  };
  return {
    start: (opts: KeepaliveOptions) => {
      calls.push(opts);
      return handle;
    },
    calls,
    closeCount: () => closed,
  };
}

function HookProbe({
  collabUrl,
  options,
}: {
  collabUrl: string | null;
  options?: UseServerKeepaliveOptions;
}) {
  useServerKeepalive(collabUrl, options);
  return <div data-testid="keepalive-probe" />;
}

describe('useServerKeepalive (Tier-3 mount)', () => {
  afterEach(() => {
    cleanup();
  });

  test('starts a single presence-invisible keepalive on mount (non-desktop)', async () => {
    const fake = makeFakeKeepalive();
    render(
      <HookProbe
        collabUrl="ws://localhost:5173/collab"
        options={{ startKeepalive: fake.start, isElectronHost: () => false }}
      />,
    );

    await waitFor(
      () => {
        expect(fake.calls.length).toBe(1);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );

    const opts = fake.calls[0];
    expect(opts.connectionId).toBeUndefined();
    expect(opts.displayName).toBeUndefined();
    expect(opts.clientName).toBeUndefined();
    expect(opts.colorSeed).toBeUndefined();
    expect(opts.pid).toBeUndefined();
    expect(await opts.resolveWsUrl(new AbortController().signal)).toBe('ws://localhost:5173');
  });

  test('waits for a resolved collabUrl before starting the keepalive', async () => {
    const fake = makeFakeKeepalive();
    render(
      <HookProbe
        collabUrl={null}
        options={{ startKeepalive: fake.start, isElectronHost: () => false }}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(fake.calls).toHaveLength(0);
  });

  test('skips the keepalive entirely inside an Electron host', async () => {
    const fake = makeFakeKeepalive();
    render(
      <HookProbe
        collabUrl="ws://localhost:5173/collab"
        options={{ startKeepalive: fake.start, isElectronHost: () => true }}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(fake.calls.length).toBe(0);
  });

  test('closes the old keepalive and starts one for the changed collabUrl', async () => {
    const fake = makeFakeKeepalive();
    const options = { startKeepalive: fake.start, isElectronHost: () => false };
    const { rerender } = render(
      <HookProbe collabUrl="ws://localhost:1111/collab" options={options} />,
    );

    await waitFor(
      () => {
        expect(fake.calls.length).toBe(1);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );
    expect(await fake.calls[0].resolveWsUrl(new AbortController().signal)).toBe(
      'ws://localhost:1111',
    );

    rerender(<HookProbe collabUrl="ws://localhost:2222/collab" options={options} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(fake.closeCount()).toBe(1);
    expect(fake.calls).toHaveLength(2);
    expect(await fake.calls[1].resolveWsUrl(new AbortController().signal)).toBe(
      'ws://localhost:2222',
    );
  });

  test('closes the keepalive on unmount', async () => {
    const fake = makeFakeKeepalive();
    const { unmount } = render(
      <HookProbe
        collabUrl="ws://localhost:5173/collab"
        options={{ startKeepalive: fake.start, isElectronHost: () => false }}
      />,
    );

    await waitFor(
      () => {
        expect(fake.calls.length).toBe(1);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );

    unmount();
    expect(fake.closeCount()).toBe(1);
  });
});
