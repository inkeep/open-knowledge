import type {
  CloudConnection,
  CloudConnectionEvent,
  CloudConnectionEventKind,
  CloudConnectionState,
} from './cloud-connection-machine';

export const STATES: Record<CloudConnection, CloudConnectionState> = {
  connecting: { kind: 'connecting' },
  synced: { kind: 'synced' },
  slow: { kind: 'slow', on: 'listing' },
  reconnecting: { kind: 'reconnecting' },
  offline: { kind: 'offline' },
};

export const EVENTS: Record<CloudConnectionEventKind, CloudConnectionEvent> = {
  opening: { kind: 'opening' },
  'socket-up': { kind: 'socket-up' },
  connected: { kind: 'connected' },
  'answer-overdue': { kind: 'answer-overdue', on: 'page' },
  'reconnect-grace-elapsed': { kind: 'reconnect-grace-elapsed' },
  'offline-grace-elapsed': { kind: 'offline-grace-elapsed' },
  'browser-offline': { kind: 'browser-offline' },
};
