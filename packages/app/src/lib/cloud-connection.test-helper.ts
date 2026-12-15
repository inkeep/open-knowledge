import { WebSocketStatus } from '@hocuspocus/provider';
import type { BrowserNetwork, CloudSocket } from './cloud-connection';

type FakeSocketStatus = 'connecting' | 'connected' | 'disconnected';

const STATUSES: Readonly<Record<FakeSocketStatus, WebSocketStatus>> = {
  connecting: WebSocketStatus.Connecting,
  connected: WebSocketStatus.Connected,
  disconnected: WebSocketStatus.Disconnected,
};

export interface FakeCloudSocket extends CloudSocket {
  set(status: FakeSocketStatus): void;
  closeOnPurpose(): void;
  reopen(): void;
  keepOpenWhileClosedOnPurpose(closed: boolean): void;
  readonly closedOnPurpose: () => boolean;
}

export function fakeCloudSocket(initial: FakeSocketStatus = 'connecting'): FakeCloudSocket {
  const listeners = new Set<() => void>();
  let status = STATUSES[initial];
  let parked = false;
  const set = (next: FakeSocketStatus) => {
    status = STATUSES[next];
    for (const listener of listeners) listener();
  };
  return {
    get status() {
      return status;
    },
    on: (_event, listener) => listeners.add(listener),
    off: (_event, listener) => listeners.delete(listener),
    set,
    closeOnPurpose() {
      parked = true;
      set('disconnected');
    },
    reopen() {
      parked = false;
      set('connecting');
    },
    keepOpenWhileClosedOnPurpose(closed) {
      parked = closed;
    },
    closedOnPurpose: () => parked,
  };
}

export interface FakeBrowserNetwork extends BrowserNetwork {
  set(online: boolean): void;
}

export function fakeBrowserNetwork(): FakeBrowserNetwork {
  const listeners = new Set<() => void>();
  let online = true;
  return {
    isOnline: () => online,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      online = next;
      for (const listener of listeners) listener();
    },
  };
}
