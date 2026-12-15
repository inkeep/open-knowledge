import { describe, expect, test } from 'vitest';
import {
  CHANNEL_IDLE,
  RECONNECT_MAX_MS,
  reconnectDelayMs,
  stepThreadChannel,
  THREAD_CHANNEL_TRANSITIONS,
  type ThreadChannelEvent,
  type ThreadChannelEventKind,
  type ThreadChannelState,
  type ThreadChannelStateKind,
  threadConnectionStatus,
} from './thread-channel-machine';
import { ADVERTISED_CAPABILITIES, EVENTS, STATES } from './thread-channel-machine.test-helper';

type Expected = ThreadChannelState | 'stay' | `refuse:${string}`;

const READY_ADVERTISED: ThreadChannelState = {
  kind: 'ready',
  generation: 3,
  capabilities: ADVERTISED_CAPABILITIES,
};
const THIRD_FAILURE: ThreadChannelState = {
  kind: 'waiting-to-reconnect',
  generation: 3,
  failures: 3,
  delayMs: 2_000,
};
const FIRST_FAILURE: ThreadChannelState = {
  kind: 'waiting-to-reconnect',
  generation: 3,
  failures: 1,
  delayMs: 500,
};
const STOPPED: ThreadChannelState = { kind: 'idle', generation: 3 };

const EXPECTED: Record<ThreadChannelEventKind, Record<ThreadChannelStateKind, Expected>> = {
  'socket-created': {
    idle: { kind: 'connecting', generation: 4, failures: 0 },
    connecting: 'refuse:socket-live',
    handshaking: 'refuse:socket-live',
    ready: 'refuse:socket-live',
    'waiting-to-reconnect': { kind: 'connecting', generation: 4, failures: 2 },
  },
  'socket-failed': {
    idle: FIRST_FAILURE,
    connecting: 'refuse:socket-live',
    handshaking: 'refuse:socket-live',
    ready: 'refuse:socket-live',
    'waiting-to-reconnect': THIRD_FAILURE,
  },
  'socket-opened': {
    idle: 'refuse:not-connecting',
    connecting: { kind: 'handshaking', generation: 3 },
    handshaking: 'refuse:not-connecting',
    ready: 'refuse:not-connecting',
    'waiting-to-reconnect': 'refuse:not-connecting',
  },
  'roster-received': {
    idle: 'refuse:no-socket',
    connecting: READY_ADVERTISED,
    handshaking: READY_ADVERTISED,
    ready: READY_ADVERTISED,
    'waiting-to-reconnect': 'refuse:no-socket',
  },
  'socket-closed': {
    idle: 'refuse:no-socket',
    connecting: THIRD_FAILURE,
    handshaking: FIRST_FAILURE,
    ready: FIRST_FAILURE,
    'waiting-to-reconnect': 'refuse:no-socket',
  },
  stopped: {
    idle: 'stay',
    connecting: STOPPED,
    handshaking: STOPPED,
    ready: STOPPED,
    'waiting-to-reconnect': STOPPED,
  },
};

describe('agent chat channel machine', () => {
  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadChannelEventKind,
    Record<ThreadChannelStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      ThreadChannelStateKind,
      Expected,
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const given = STATES[stateKind];
        const { step, next } = stepThreadChannel(given, EVENTS[eventKind]);
        expect(step).toBe(THREAD_CHANNEL_TRANSITIONS[eventKind][stateKind]);
        if (expected === 'stay') {
          expect(step).toEqual({ kind: 'stay' });
          expect(next).toBe(given);
        } else if (typeof expected === 'string') {
          expect(step).toEqual({ kind: 'refuse', refusal: expected.slice('refuse:'.length) });
          expect(next).toBe(given);
        } else {
          expect(step).toEqual({ kind: 'move', to: expected.kind });
          expect(next).toEqual(expected);
        }
      });
    }
  }

  test('the expectations and the table cover every event in every state', () => {
    for (const rows of [EXPECTED, THREAD_CHANNEL_TRANSITIONS]) {
      expect(Object.keys(rows).sort()).toEqual(Object.keys(EVENTS).sort());
      for (const row of Object.values(rows))
        expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
    }
  });

  test('a socket someone is waiting on skips the backoff it would otherwise keep', () => {
    expect(
      stepThreadChannel(STATES['waiting-to-reconnect'], { kind: 'socket-created', hurried: true })
        .next,
    ).toEqual({ kind: 'connecting', generation: 4, failures: 0 });
  });

  function waitsWhileNothingOpens(first: ThreadChannelEvent): number[] {
    let state: ThreadChannelState = CHANNEL_IDLE;
    const send = (event: ThreadChannelEvent): void => {
      const { step, next } = stepThreadChannel(state, event);
      if (step.kind !== 'move') throw new Error(`${event.kind} did not move from ${state.kind}`);
      state = next;
    };
    const waits: number[] = [];
    send(first);
    for (let attempt = 0; attempt < 7; attempt += 1) {
      if (state.kind === 'connecting') send({ kind: 'socket-closed' });
      if (state.kind === 'waiting-to-reconnect') waits.push(state.delayMs);
      send({ kind: 'socket-created', hurried: false });
    }
    return waits;
  }

  test('a server that never answers is retried after half a second, doubling to the cap', () => {
    const doubling = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000];
    expect(waitsWhileNothingOpens({ kind: 'socket-created', hurried: true })).toEqual(doubling);
    expect(waitsWhileNothingOpens({ kind: 'socket-failed' })).toEqual(doubling);
  });

  test('a socket that opened and then dropped is retried after half a second, then doubles', () => {
    const dropped = stepThreadChannel(STATES.ready, { kind: 'socket-closed' }).next;
    expect(dropped).toMatchObject({ kind: 'waiting-to-reconnect', failures: 1, delayMs: 500 });
    const retried = stepThreadChannel(dropped, { kind: 'socket-created', hurried: false }).next;
    expect(stepThreadChannel(retried, { kind: 'socket-closed' }).next).toMatchObject({
      kind: 'waiting-to-reconnect',
      failures: 2,
      delayMs: 1_000,
    });
  });

  test('the wait never exceeds the cap however many attempts failed', () => {
    expect(reconnectDelayMs(0)).toBe(500);
    expect(reconnectDelayMs(40)).toBe(RECONNECT_MAX_MS);
  });

  test('the connection status the app reads is a view of the channel state', () => {
    expect(
      (Object.keys(STATES) as ThreadChannelStateKind[]).map((kind) =>
        threadConnectionStatus(STATES[kind]),
      ),
    ).toEqual(['idle', 'connecting', 'open', 'open', 'closed']);
  });
});
