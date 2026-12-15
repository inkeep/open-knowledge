import { WebSocketStatus } from '@hocuspocus/provider';
import { useSyncExternalStore } from 'react';
import { CLOUD_DISCONNECT_NOTICE_MS } from './cloud-connection-copy';
import {
  CLOUD_CONNECTION_CONNECTING,
  type CloudAnswer,
  type CloudConnection,
  type CloudConnectionEvent,
  type CloudConnectionLabel,
  type CloudConnectionState,
  cloudConnectionLabel,
  stepCloudConnection,
} from './cloud-connection-machine';
import { StepRunner } from './machines/step-runner';
import { trackTransitions } from './machines/transition-tracker';
import { mark } from './perf';
import { offlineWithoutServer, subscribeOfflineWithoutServer } from './server-reachability';

export type { CloudAnswer, CloudConnection } from './cloud-connection-machine';
export { cloudConnectionLost } from './cloud-connection-machine';

export const RECONNECTING_GRACE_MS = 3_000;
export const OFFLINE_GRACE_MS = CLOUD_DISCONNECT_NOTICE_MS;
export const SLOW_ANSWER_GRACE_MS = 3_000;

export interface CloudSocket {
  readonly status: WebSocketStatus;
  on(event: 'status', listener: () => void): unknown;
  off(event: 'status', listener: () => void): unknown;
}

export interface BrowserNetwork {
  isOnline(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface CloudConnectionMonitor {
  readonly current: () => CloudConnection;
  readonly snapshot: () => CloudConnectionState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly bindSocket: (socket: CloudSocket, parked: () => boolean) => () => void;
  readonly awaitAnswer: (on: CloudAnswer) => () => void;
  readonly dispose: () => void;
}

function connectionTracker(initial: CloudConnectionLabel) {
  return trackTransitions<CloudConnectionLabel, CloudConnectionEvent['kind'], never>(
    {
      transition: (transition) => mark('ok/connection/transition', { ...transition }),
      refusal: () => {},
    },
    initial,
  );
}

export function createCloudConnectionMonitor(network: BrowserNetwork): CloudConnectionMonitor {
  const runner = new StepRunner<
    CloudConnectionState,
    CloudConnectionEvent,
    never,
    CloudConnectionLabel
  >(
    {
      initial: CLOUD_CONNECTION_CONNECTING,
      step: stepCloudConnection,
      label: cloudConnectionLabel,
    },
    connectionTracker,
  );
  const send = (kind: Exclude<CloudConnectionEvent['kind'], 'answer-overdue'>) =>
    runner.send({ kind });
  const waits = new Map<symbol, { readonly on: CloudAnswer; readonly startedAt: number }>();
  let socket: CloudSocket | null = null;
  let socketParked: () => boolean = () => false;
  let answering = false;
  let lossOutlastedGrace = false;
  let connectedAt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let offlineTimer: ReturnType<typeof setTimeout> | null = null;
  let overdueTimer: ReturnType<typeof setTimeout> | null = null;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  };
  const clearOfflineTimer = () => {
    if (offlineTimer !== null) clearTimeout(offlineTimer);
    offlineTimer = null;
  };
  const clearLossTimers = () => {
    clearReconnectTimer();
    clearOfflineTimer();
    lossOutlastedGrace = false;
  };
  const answersCaughtUp = () => {
    clearOfflineTimer();
    lossOutlastedGrace = false;
  };
  const socketAnswering = () => socket === null || socket.status === WebSocketStatus.Connected;
  const clearOverdueTimer = () => {
    if (overdueTimer !== null) clearTimeout(overdueTimer);
    overdueTimer = null;
  };

  const evaluateWaits = () => {
    clearOverdueTimer();
    const now = Date.now();
    let next: { readonly on: CloudAnswer; readonly due: number } | null = null;
    for (const { on, startedAt } of waits.values()) {
      const due = Math.max(startedAt, connectedAt) + SLOW_ANSWER_GRACE_MS;
      if (next === null || due < next.due) next = { on, due };
    }
    if (next === null) {
      send('connected');
      return;
    }
    const current = runner.snapshot();
    if (next.due <= now) {
      if (current.kind !== 'slow' || current.on !== next.on)
        runner.send({ kind: 'answer-overdue', on: next.on });
      return;
    }
    if (current.kind === 'slow') send('connected');
    overdueTimer = setTimeout(evaluateWaits, next.due - now);
  };

  const evaluate = () => {
    if (!network.isOnline()) {
      answering = false;
      clearLossTimers();
      clearOverdueTimer();
      send('browser-offline');
      return;
    }
    if (socketParked() && !socketAnswering()) {
      answering = false;
      clearLossTimers();
      clearOverdueTimer();
      return;
    }
    if (socketAnswering()) {
      if (!answering) connectedAt = Date.now();
      answering = true;
      clearReconnectTimer();
      if (waits.size === 0) answersCaughtUp();
      else send('socket-up');
      evaluateWaits();
      return;
    }
    answering = false;
    clearOverdueTimer();
    if (runner.snapshot().kind === 'offline') return;
    if (lossOutlastedGrace) {
      clearLossTimers();
      send('offline-grace-elapsed');
      return;
    }
    reconnectTimer ??= setTimeout(() => {
      reconnectTimer = null;
      send('reconnect-grace-elapsed');
    }, RECONNECTING_GRACE_MS);
    offlineTimer ??= setTimeout(() => {
      offlineTimer = null;
      if (socketAnswering()) lossOutlastedGrace = true;
      else send('offline-grace-elapsed');
    }, OFFLINE_GRACE_MS);
  };

  const stopNetwork = network.subscribe(evaluate);
  evaluate();

  return {
    current: () => runner.snapshot().kind,
    snapshot: runner.snapshot,
    subscribe: runner.subscribe,
    bindSocket(next, parked) {
      socket?.off('status', evaluate);
      socket = next;
      socketParked = parked;
      answering = false;
      next.on('status', evaluate);
      clearLossTimers();
      send('opening');
      evaluate();
      return () => {
        if (socket !== next) return;
        next.off('status', evaluate);
        socket = null;
        socketParked = () => false;
        answering = false;
        clearLossTimers();
        evaluate();
      };
    },
    awaitAnswer(on) {
      const wait = Symbol(on);
      waits.set(wait, { on, startedAt: Date.now() });
      if (answering) evaluateWaits();
      return () => {
        if (!waits.delete(wait) || !answering) return;
        if (waits.size === 0) answersCaughtUp();
        evaluateWaits();
      };
    },
    dispose() {
      stopNetwork();
      socket?.off('status', evaluate);
      socket = null;
      clearLossTimers();
      clearOverdueTimer();
    },
  };
}

const browserNetwork: BrowserNetwork = {
  isOnline: () => !offlineWithoutServer(),
  subscribe: subscribeOfflineWithoutServer,
};

// precedent #project-scope-as-one-unit app-wide: one connection state per page, since every brain on the page reaches the same Cloud server over the same browser network; a brain switch rebinds its socket rather than resetting the state.
let pageMonitor: CloudConnectionMonitor | null = null;

function monitor(): CloudConnectionMonitor {
  pageMonitor ??= createCloudConnectionMonitor(browserNetwork);
  return pageMonitor;
}

export function cloudConnection(): CloudConnection {
  return monitor().current();
}

export function subscribeCloudConnection(listener: () => void): () => void {
  return monitor().subscribe(listener);
}

export function bindCloudConnectionSocket(socket: CloudSocket, parked: () => boolean): () => void {
  return monitor().bindSocket(socket, parked);
}

export function awaitCloudAnswer(on: CloudAnswer): () => void {
  return monitor().awaitAnswer(on);
}

export function useCloudConnection(): CloudConnection {
  return useSyncExternalStore(subscribeCloudConnection, cloudConnection, cloudConnection);
}
