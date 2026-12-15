import { describe, expect, test } from 'vitest';
import {
  NO_SYNCED_AGENT_HOST,
  SYNCED_AGENT_TRANSITIONS,
  type SyncedAgentEvent,
  type SyncedAgentEventKind,
  type SyncedAgentRefusal,
  type SyncedAgentState,
  type SyncedAgentStateKind,
  stepSyncedAgent,
  syncedAgentStateOf,
  syncedAgentStatusEvent,
} from './synced-agent-machine.ts';

const STATES: Record<SyncedAgentStateKind, SyncedAgentState> = {
  'no-host': NO_SYNCED_AGENT_HOST,
  'host-down': { kind: 'host-down', connection: 4, status: 'connecting' },
  answering: { kind: 'answering', connection: 4 },
  unsupported: { kind: 'unsupported', connection: 4 },
};

const EVENTS: Record<SyncedAgentEventKind, SyncedAgentEvent> = {
  'host-running': { kind: 'host-running' },
  'host-not-running': { kind: 'host-not-running', status: 'could-not-start' },
  'query-unsupported': { kind: 'query-unsupported' },
};

type Expected = SyncedAgentState | 'stay' | SyncedAgentRefusal;

const EXPECTED: Record<SyncedAgentEventKind, Record<SyncedAgentStateKind, Expected>> = {
  'host-running': {
    'no-host': 'no-host',
    'host-down': { kind: 'answering', connection: 5 },
    answering: { kind: 'answering', connection: 5 },
    unsupported: { kind: 'answering', connection: 5 },
  },
  'host-not-running': {
    'no-host': 'no-host',
    'host-down': { kind: 'host-down', connection: 5, status: 'could-not-start' },
    answering: { kind: 'host-down', connection: 5, status: 'could-not-start' },
    unsupported: { kind: 'host-down', connection: 5, status: 'could-not-start' },
  },
  'query-unsupported': {
    'no-host': 'no-host',
    'host-down': 'not-answering',
    answering: { kind: 'unsupported', connection: 4 },
    unsupported: 'stay',
  },
};

describe('the synced agent transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as SyncedAgentEventKind, state as SyncedAgentStateKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(
      Object.keys(SYNCED_AGENT_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, kind, expected) => {
    const state = STATES[kind];
    const { step, next } = stepSyncedAgent(state, EVENTS[event]);
    expect(step).toBe(SYNCED_AGENT_TRANSITIONS[event][kind]);
    if (expected === 'stay') {
      expect(step).toEqual({ kind: 'stay' });
      expect(next).toBe(state);
      return;
    }
    if (typeof expected === 'string') {
      expect(step).toEqual({ kind: 'refuse', refusal: expected });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
  });
});

test.each([
  [null, NO_SYNCED_AGENT_HOST],
  ['running', { kind: 'answering', connection: 0 }],
  ['newer-host', { kind: 'host-down', connection: 0, status: 'newer-host' }],
] as const)('an app whose background host is %s starts in the matching state', (status, state) => {
  expect(syncedAgentStateOf(status)).toEqual(state);
});

test('a running status and every other status become their own events', () => {
  expect(syncedAgentStatusEvent('running')).toEqual({ kind: 'host-running' });
  expect(syncedAgentStatusEvent('could-not-start')).toEqual({
    kind: 'host-not-running',
    status: 'could-not-start',
  });
});
