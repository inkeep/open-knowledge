export type CloudConnection = 'connecting' | 'synced' | 'slow' | 'reconnecting' | 'offline';

export type CloudAnswer = 'page' | 'listing';

export type CloudConnectionState =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'synced' }
  | { readonly kind: 'slow'; readonly on: CloudAnswer }
  | { readonly kind: 'reconnecting' }
  | { readonly kind: 'offline' };

export type CloudConnectionEvent =
  | { readonly kind: 'opening' }
  | { readonly kind: 'socket-up' }
  | { readonly kind: 'connected' }
  | { readonly kind: 'answer-overdue'; readonly on: CloudAnswer }
  | { readonly kind: 'reconnect-grace-elapsed' }
  | { readonly kind: 'offline-grace-elapsed' }
  | { readonly kind: 'browser-offline' };

export type CloudConnectionEventKind = CloudConnectionEvent['kind'];

export type CloudConnectionStep<To extends CloudConnection = CloudConnection> =
  | { readonly kind: 'move'; readonly to: To }
  | { readonly kind: 'stay' };

type CloudConnectionTarget<Event extends CloudConnectionEventKind> = Event extends 'answer-overdue'
  ? 'slow'
  : Exclude<CloudConnection, 'slow'>;

const stay = { kind: 'stay' } as const;
const move = <To extends CloudConnection>(to: To) => ({ kind: 'move', to }) as const;

export const CLOUD_CONNECTION_TRANSITIONS: {
  readonly [Event in CloudConnectionEventKind]: Readonly<
    Record<CloudConnection, CloudConnectionStep<CloudConnectionTarget<Event>>>
  >;
} = {
  opening: {
    connecting: stay,
    synced: move('connecting'),
    slow: move('connecting'),
    reconnecting: move('connecting'),
    offline: stay,
  },
  'socket-up': {
    connecting: stay,
    synced: stay,
    slow: stay,
    reconnecting: stay,
    offline: move('reconnecting'),
  },
  connected: {
    connecting: move('synced'),
    synced: stay,
    slow: move('synced'),
    reconnecting: move('synced'),
    offline: move('synced'),
  },
  'answer-overdue': {
    connecting: move('slow'),
    synced: move('slow'),
    slow: move('slow'),
    reconnecting: move('slow'),
    offline: move('slow'),
  },
  'reconnect-grace-elapsed': {
    connecting: stay,
    synced: move('reconnecting'),
    slow: move('reconnecting'),
    reconnecting: stay,
    offline: stay,
  },
  'offline-grace-elapsed': {
    connecting: move('offline'),
    synced: move('offline'),
    slow: move('offline'),
    reconnecting: move('offline'),
    offline: stay,
  },
  'browser-offline': {
    connecting: move('offline'),
    synced: move('offline'),
    slow: move('offline'),
    reconnecting: move('offline'),
    offline: stay,
  },
};

export const CLOUD_CONNECTION_CONNECTING: CloudConnectionState = Object.freeze({
  kind: 'connecting',
});

export function stepCloudConnection(
  state: CloudConnectionState,
  event: CloudConnectionEvent,
): { readonly step: CloudConnectionStep; readonly next: CloudConnectionState } {
  if (event.kind === 'answer-overdue') {
    const step = CLOUD_CONNECTION_TRANSITIONS[event.kind][state.kind];
    return { step, next: step.kind === 'move' ? { kind: step.to, on: event.on } : state };
  }
  const step = CLOUD_CONNECTION_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? { kind: step.to } : state };
}

export type CloudConnectionLabel = Exclude<CloudConnection, 'slow'> | `slow:${CloudAnswer}`;

export function cloudConnectionLabel(state: CloudConnectionState): CloudConnectionLabel {
  return state.kind === 'slow' ? `slow:${state.on}` : state.kind;
}

export function cloudConnectionLost(connection: CloudConnection): boolean {
  return connection === 'reconnecting' || connection === 'offline';
}
