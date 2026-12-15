import type { ThreadAttachmentCapabilities } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { SteppedMachine } from '../machines/step-runner';

export const RECONNECT_MIN_MS = 500;
export const RECONNECT_MAX_MS = 15_000;

export type ThreadChannelState =
  | { readonly kind: 'idle'; readonly generation: number }
  | { readonly kind: 'connecting'; readonly generation: number; readonly failures: number }
  | { readonly kind: 'handshaking'; readonly generation: number }
  | {
      readonly kind: 'ready';
      readonly generation: number;
      readonly capabilities: ThreadAttachmentCapabilities | null;
    }
  | {
      readonly kind: 'waiting-to-reconnect';
      readonly generation: number;
      readonly failures: number;
      readonly delayMs: number;
    };

export type ThreadChannelStateKind = ThreadChannelState['kind'];

export type ThreadChannelEvent =
  | { readonly kind: 'socket-created'; readonly hurried: boolean }
  | { readonly kind: 'socket-failed' }
  | { readonly kind: 'socket-opened' }
  | {
      readonly kind: 'roster-received';
      readonly capabilities: ThreadAttachmentCapabilities | null;
    }
  | { readonly kind: 'socket-closed' }
  | { readonly kind: 'stopped' };

export type ThreadChannelEventKind = ThreadChannelEvent['kind'];

export type ThreadChannelRefusal = 'socket-live' | 'not-connecting' | 'no-socket';

export type ThreadChannelStep =
  | { readonly kind: 'move'; readonly to: ThreadChannelStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ThreadChannelRefusal };

export type ThreadConnectionStatus = 'idle' | 'connecting' | 'open' | 'closed';

const stay: ThreadChannelStep = { kind: 'stay' };
const to = (kind: ThreadChannelStateKind): ThreadChannelStep => ({ kind: 'move', to: kind });
const socketLive: ThreadChannelStep = { kind: 'refuse', refusal: 'socket-live' };
const notConnecting: ThreadChannelStep = { kind: 'refuse', refusal: 'not-connecting' };
const noSocket: ThreadChannelStep = { kind: 'refuse', refusal: 'no-socket' };

export const THREAD_CHANNEL_TRANSITIONS: Readonly<
  Record<ThreadChannelEventKind, Readonly<Record<ThreadChannelStateKind, ThreadChannelStep>>>
> = {
  'socket-created': {
    idle: to('connecting'),
    connecting: socketLive,
    handshaking: socketLive,
    ready: socketLive,
    'waiting-to-reconnect': to('connecting'),
  },
  'socket-failed': {
    idle: to('waiting-to-reconnect'),
    connecting: socketLive,
    handshaking: socketLive,
    ready: socketLive,
    'waiting-to-reconnect': to('waiting-to-reconnect'),
  },
  'socket-opened': {
    idle: notConnecting,
    connecting: to('handshaking'),
    handshaking: notConnecting,
    ready: notConnecting,
    'waiting-to-reconnect': notConnecting,
  },
  'roster-received': {
    idle: noSocket,
    connecting: to('ready'),
    handshaking: to('ready'),
    ready: to('ready'),
    'waiting-to-reconnect': noSocket,
  },
  'socket-closed': {
    idle: noSocket,
    connecting: to('waiting-to-reconnect'),
    handshaking: to('waiting-to-reconnect'),
    ready: to('waiting-to-reconnect'),
    'waiting-to-reconnect': noSocket,
  },
  stopped: {
    idle: stay,
    connecting: to('idle'),
    handshaking: to('idle'),
    ready: to('idle'),
    'waiting-to-reconnect': to('idle'),
  },
};

export const CHANNEL_IDLE: ThreadChannelState = Object.freeze({ kind: 'idle', generation: 0 });

export function reconnectDelayMs(failures: number): number {
  return Math.min(RECONNECT_MIN_MS * 2 ** failures, RECONNECT_MAX_MS);
}

function failuresSoFar(state: ThreadChannelState): number {
  return state.kind === 'connecting' || state.kind === 'waiting-to-reconnect' ? state.failures : 0;
}

function waitAfterFailure(state: ThreadChannelState, failuresBefore: number): ThreadChannelState {
  return {
    kind: 'waiting-to-reconnect',
    generation: state.generation,
    failures: failuresBefore + 1,
    delayMs: reconnectDelayMs(failuresBefore),
  };
}

function enter(state: ThreadChannelState, event: ThreadChannelEvent): ThreadChannelState {
  switch (event.kind) {
    case 'socket-created':
      return {
        kind: 'connecting',
        generation: state.generation + 1,
        failures: event.hurried ? 0 : failuresSoFar(state),
      };
    case 'socket-failed':
      return waitAfterFailure(state, failuresSoFar(state));
    case 'socket-opened':
      return { kind: 'handshaking', generation: state.generation };
    case 'roster-received':
      return { kind: 'ready', generation: state.generation, capabilities: event.capabilities };
    case 'socket-closed':
      return waitAfterFailure(state, state.kind === 'connecting' ? state.failures : 0);
    case 'stopped':
      return { kind: 'idle', generation: state.generation };
    default:
      return event satisfies never;
  }
}

export function stepThreadChannel(
  state: ThreadChannelState,
  event: ThreadChannelEvent,
): { readonly step: ThreadChannelStep; readonly next: ThreadChannelState } {
  const step = THREAD_CHANNEL_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}

export function threadConnectionStatus(state: ThreadChannelState): ThreadConnectionStatus {
  switch (state.kind) {
    case 'idle':
      return 'idle';
    case 'connecting':
      return 'connecting';
    case 'handshaking':
    case 'ready':
      return 'open';
    case 'waiting-to-reconnect':
      return 'closed';
    default:
      return state satisfies never;
  }
}

export const THREAD_CHANNEL_MACHINE: SteppedMachine<
  ThreadChannelState,
  ThreadChannelEvent,
  ThreadChannelRefusal,
  ThreadChannelStateKind
> = {
  initial: CHANNEL_IDLE,
  step: stepThreadChannel,
  label: (state) => state.kind,
};
