import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BackgroundThrottleReporter } from './BackgroundThrottleReporter';

let pendingListener: (() => void) | null = null;
let poolPending = false;
const fakePool = {
  hasAnyUnsyncedWork: () => poolPending,
  addUnsyncedWorkListener: (cb: () => void) => {
    pendingListener = cb;
    return () => {
      pendingListener = null;
    };
  },
};

vi.mock('./DocumentContext', () => ({
  useDocumentContext: () => ({ providerPool: fakePool }),
}));

function installFakeBridge(): ReturnType<typeof vi.fn> {
  const notifyBackgroundThrottle = vi.fn();
  vi.stubGlobal('okDesktop', { editor: { notifyBackgroundThrottle } });
  return notifyBackgroundThrottle;
}

describe('BackgroundThrottleReporter', () => {
  afterEach(() => {
    cleanup();
    pendingListener = null;
    poolPending = false;
    vi.unstubAllGlobals();
  });

  test('seeds main with the current state and reports the pending-work edge', () => {
    const notify = installFakeBridge();
    render(<BackgroundThrottleReporter />);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith({ hasPendingWork: false });

    poolPending = true;
    pendingListener?.();
    expect(notify).toHaveBeenLastCalledWith({ hasPendingWork: true });
  });

  test('is inert outside the Electron host (no window.okDesktop)', () => {
    expect(() => render(<BackgroundThrottleReporter />)).not.toThrow();
    expect(pendingListener).toBeNull();
  });

  test('is inert on a bridge whose editor lacks notifyBackgroundThrottle (older shell)', () => {
    vi.stubGlobal('okDesktop', { editor: { notifyActiveTargetChanged: () => {} } });
    expect(() => render(<BackgroundThrottleReporter />)).not.toThrow();
    expect(pendingListener).toBeNull();
  });
});
