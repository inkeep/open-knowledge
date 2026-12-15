import type { HostSnapshot } from '@inkeep/openknowledge-core/agent-registry';
import { describe, expect, test } from 'vitest';
import {
  type ConnectionsAnswer,
  type ConnectionsRead,
  type ConnectionsReadState,
  connectionsAccessOf,
  connectionsReadAwaiting,
  connectionsReadFailure,
  connectionsReadNotice,
  FIRST_CONNECTIONS_READ,
  snapshotHasFacts,
  transitionConnectionsRead,
} from './agent-connections-read-state';

const FACTS: HostSnapshot = {
  probes: { env: 'desktop', satisfiers: { 'claude:mcp:project': { state: 'satisfied' } } },
  detection: { detected: ['claude'], probed: true },
} as unknown as HostSnapshot;
const LATER_FACTS: HostSnapshot = {
  ...FACTS,
  detection: { detected: ['claude', 'codex'], probed: true },
} as unknown as HostSnapshot;
const NO_FACTS: HostSnapshot = {
  probes: { env: 'desktop', satisfiers: { 'claude:mcp:project': { state: 'unprobed' } } },
  detection: { detected: [], probed: false },
} as unknown as HostSnapshot;

const answered = (snapshot: HostSnapshot | null, extra: Partial<ConnectionsAnswer> = {}) => ({
  snapshot,
  ...extra,
});

function at(read: ConnectionsRead, access: ConnectionsReadState['access'] = 'manage') {
  return { read, access } satisfies ConnectionsReadState;
}

const checking = at({ kind: 'checking', attempt: 3, snapshot: FACTS, after: null });
const retrying = at({ kind: 'checking', attempt: 3, snapshot: null, after: 'unreachable' });
const ready = at({ kind: 'ready', attempt: 3, snapshot: FACTS });
const unreachable = at({ kind: 'failed', attempt: 3, failure: 'unreachable', snapshot: FACTS });
const factless = at({ kind: 'failed', attempt: 3, failure: 'no-facts', snapshot: NO_FACTS });
const timedOut = at({ kind: 'failed', attempt: 3, failure: 'timed-out', snapshot: null });

const STATES = { checking, retrying, ready, unreachable, factless, timedOut } as const;

describe('the first read', () => {
  test('starts checking with nothing known and full access', () => {
    expect(FIRST_CONNECTIONS_READ).toEqual({
      read: { kind: 'checking', attempt: 1, snapshot: null, after: null },
      access: 'manage',
    });
    expect(connectionsReadAwaiting(FIRST_CONNECTIONS_READ.read)).toBe(1);
    expect(connectionsReadNotice(FIRST_CONNECTIONS_READ.read)).toBeNull();
  });
});

describe('retry-requested', () => {
  test.each([
    ['ready', ready, null],
    ['unreachable', unreachable, 'unreachable'],
    ['factless', factless, 'no-facts'],
    ['timedOut', timedOut, 'timed-out'],
  ] as const)('from %s starts the next attempt, keeping what is known', (_name, state, after) => {
    expect(transitionConnectionsRead(state, { kind: 'retry-requested' })).toEqual({
      ...state,
      read: { kind: 'checking', attempt: 4, snapshot: state.read.snapshot, after },
    });
  });

  test.each([
    ['checking', checking],
    ['retrying', retrying],
  ] as const)('while %s changes nothing, so repeated clicks start no extra reads', (_n, state) => {
    expect(transitionConnectionsRead(state, { kind: 'retry-requested' })).toBe(state);
  });
});

describe('invalidated', () => {
  test.each([
    ['checking', checking, null],
    ['retrying', retrying, 'unreachable'],
    ['ready', ready, null],
    ['unreachable', unreachable, 'unreachable'],
    ['factless', factless, 'no-facts'],
    ['timedOut', timedOut, 'timed-out'],
  ] as const)(
    'from %s always starts the next attempt, so a read begun before the change cannot settle',
    (_name, state, after) => {
      const next = transitionConnectionsRead(state, { kind: 'invalidated' });
      expect(next).toEqual({
        ...state,
        read: { kind: 'checking', attempt: 4, snapshot: state.read.snapshot, after },
      });
      expect(
        transitionConnectionsRead(next, {
          kind: 'read-answered',
          attempt: 3,
          answer: answered(LATER_FACTS),
        }),
      ).toBe(next);
    },
  );
});

describe('read-answered', () => {
  test.each([
    ['checking', checking],
    ['retrying', retrying],
    ['timedOut', timedOut],
  ] as const)('for the awaited attempt from %s settles the read', (_name, state) => {
    expect(
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(LATER_FACTS),
      }),
    ).toEqual(at({ kind: 'ready', attempt: 3, snapshot: LATER_FACTS }));
    expect(
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(NO_FACTS),
      }),
    ).toEqual(at({ kind: 'failed', attempt: 3, failure: 'no-facts', snapshot: NO_FACTS }));
    expect(
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(null),
      }),
    ).toEqual(
      at({ kind: 'failed', attempt: 3, failure: 'unreachable', snapshot: state.read.snapshot }),
    );
  });

  test('replaces access with what the host says it allows', () => {
    const readOnly = at(checking.read, 'unavailable');
    expect(
      transitionConnectionsRead(readOnly, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(FACTS),
      }).access,
    ).toBe('manage');
    expect(
      transitionConnectionsRead(checking, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(FACTS, { unavailable: true }),
      }).access,
    ).toBe('unavailable');
    expect(
      transitionConnectionsRead(checking, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(FACTS, { unavailable: true, devBuild: true }),
      }).access,
    ).toBe('dev-build');
  });

  test.each(Object.entries(STATES))('for an older attempt changes nothing from %s', (_n, state) => {
    expect(
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 2,
        answer: answered(LATER_FACTS),
      }),
    ).toBe(state);
  });

  test.each([
    ['ready', ready],
    ['unreachable', unreachable],
    ['factless', factless],
  ] as const)('after the attempt settled in %s changes nothing', (_name, state) => {
    expect(
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(LATER_FACTS),
      }),
    ).toBe(state);
  });
});

describe('read-threw', () => {
  test.each([
    ['checking', checking],
    ['retrying', retrying],
    ['timedOut', timedOut],
  ] as const)('for the awaited attempt from %s fails as unreachable', (_name, state) => {
    expect(transitionConnectionsRead(state, { kind: 'read-threw', attempt: 3 })).toEqual(
      at({ kind: 'failed', attempt: 3, failure: 'unreachable', snapshot: state.read.snapshot }),
    );
  });

  test.each(Object.entries(STATES))('for an older attempt changes nothing from %s', (_n, state) => {
    expect(transitionConnectionsRead(state, { kind: 'read-threw', attempt: 2 })).toBe(state);
  });

  test.each([
    ['ready', ready],
    ['unreachable', unreachable],
    ['factless', factless],
  ] as const)('after the attempt settled in %s changes nothing', (_name, state) => {
    expect(transitionConnectionsRead(state, { kind: 'read-threw', attempt: 3 })).toBe(state);
  });
});

describe('deadline-passed', () => {
  test.each([
    ['checking', checking],
    ['retrying', retrying],
  ] as const)('while %s fails as timed out but still awaits the same attempt', (_n, state) => {
    const next = transitionConnectionsRead(state, { kind: 'deadline-passed', attempt: 3 });
    expect(next).toEqual(
      at({ kind: 'failed', attempt: 3, failure: 'timed-out', snapshot: state.read.snapshot }),
    );
    expect(connectionsReadAwaiting(next.read)).toBe(3);
  });

  test.each(Object.entries(STATES).filter(([name]) => name !== 'checking' && name !== 'retrying'))(
    'from %s changes nothing',
    (_name, state) => {
      expect(transitionConnectionsRead(state, { kind: 'deadline-passed', attempt: 3 })).toBe(state);
    },
  );

  test('for an older attempt changes nothing', () => {
    expect(transitionConnectionsRead(checking, { kind: 'deadline-passed', attempt: 2 })).toBe(
      checking,
    );
  });
});

describe('change-answered', () => {
  test.each(Object.entries(STATES))(
    'with fresh facts from %s settles as the next attempt, superseding any read in flight',
    (_name, state) => {
      const next = transitionConnectionsRead(state, {
        kind: 'change-answered',
        answer: answered(LATER_FACTS),
      });
      expect(next).toEqual(at({ kind: 'ready', attempt: 4, snapshot: LATER_FACTS }));
      expect(connectionsReadAwaiting(next.read)).toBeNull();
    },
  );

  test('with a factless snapshot fails the read as factless', () => {
    expect(
      transitionConnectionsRead(ready, { kind: 'change-answered', answer: answered(NO_FACTS) }),
    ).toEqual(at({ kind: 'failed', attempt: 4, failure: 'no-facts', snapshot: NO_FACTS }));
  });

  test.each(Object.entries(STATES))(
    'with no snapshot leaves the read in %s as it is',
    (_name, state) => {
      expect(
        transitionConnectionsRead(state, { kind: 'change-answered', answer: answered(null) }),
      ).toBe(state);
    },
  );

  test('only ever narrows access', () => {
    const readOnly = at(ready.read, 'unavailable');
    expect(
      transitionConnectionsRead(readOnly, { kind: 'change-answered', answer: answered(FACTS) })
        .access,
    ).toBe('unavailable');
    expect(
      transitionConnectionsRead(ready, {
        kind: 'change-answered',
        answer: answered(null, { unavailable: true, devBuild: true }),
      }),
    ).toEqual(at(ready.read, 'dev-build'));
  });
});

describe('what the page shows', () => {
  test.each([
    ['checking', checking, null, 3],
    ['retrying', retrying, 'retrying', 3],
    ['ready', ready, null, null],
    ['unreachable', unreachable, 'failed', null],
    ['factless', factless, 'failed', null],
    ['timedOut', timedOut, 'failed', 3],
  ] as const)('%s shows notice %s and awaits attempt %s', (_name, state, notice, awaiting) => {
    expect(connectionsReadNotice(state.read)).toBe(notice);
    expect(connectionsReadAwaiting(state.read)).toBe(awaiting);
  });

  test.each([
    ['checking', checking, null],
    ['retrying', retrying, 'unreachable'],
    ['ready', ready, null],
    ['unreachable', unreachable, 'unreachable'],
    ['factless', factless, 'no-facts'],
    ['timedOut', timedOut, 'timed-out'],
  ] as const)('%s names failure %s for agents reading the page', (_name, state, failure) => {
    expect(connectionsReadFailure(state.read)).toBe(failure);
  });

  test('a host that cannot apply changes reads as read-only, and a dev build says so', () => {
    expect(connectionsAccessOf(answered(FACTS))).toBe('manage');
    expect(connectionsAccessOf(answered(null, { unavailable: true }))).toBe('unavailable');
    expect(connectionsAccessOf(answered(FACTS, { unavailable: true, devBuild: true }))).toBe(
      'dev-build',
    );
    expect(connectionsAccessOf(answered(FACTS, { devBuild: true }))).toBe('manage');
  });

  test('a snapshot has facts only when at least one probe answered', () => {
    expect(snapshotHasFacts(NO_FACTS)).toBe(false);
    expect(snapshotHasFacts(FACTS)).toBe(true);
  });
});
