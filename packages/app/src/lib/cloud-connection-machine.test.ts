import { describe, expect, test } from 'vitest';
import {
  type CloudConnection,
  type CloudConnectionEventKind,
  cloudConnectionLabel,
  cloudConnectionLost,
  stepCloudConnection,
} from './cloud-connection-machine';
import { EVENTS, STATES } from './cloud-connection-machine.test-helper';

type Cell = CloudConnection | 'stay';

const EXPECTED: Record<CloudConnectionEventKind, Record<CloudConnection, Cell>> = {
  opening: {
    connecting: 'stay',
    synced: 'connecting',
    slow: 'connecting',
    reconnecting: 'connecting',
    offline: 'stay',
  },
  'socket-up': {
    connecting: 'stay',
    synced: 'stay',
    slow: 'stay',
    reconnecting: 'stay',
    offline: 'reconnecting',
  },
  connected: {
    connecting: 'synced',
    synced: 'stay',
    slow: 'synced',
    reconnecting: 'synced',
    offline: 'synced',
  },
  'answer-overdue': {
    connecting: 'slow',
    synced: 'slow',
    slow: 'slow',
    reconnecting: 'slow',
    offline: 'slow',
  },
  'reconnect-grace-elapsed': {
    connecting: 'stay',
    synced: 'reconnecting',
    slow: 'reconnecting',
    reconnecting: 'stay',
    offline: 'stay',
  },
  'offline-grace-elapsed': {
    connecting: 'offline',
    synced: 'offline',
    slow: 'offline',
    reconnecting: 'offline',
    offline: 'stay',
  },
  'browser-offline': {
    connecting: 'offline',
    synced: 'offline',
    slow: 'offline',
    reconnecting: 'offline',
    offline: 'stay',
  },
};

const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
  Object.entries(row).map(([state, cell]) => ({
    event: event as CloudConnectionEventKind,
    state: state as CloudConnection,
    cell,
  })),
);

describe('the connection machine', () => {
  test.each(cells)('$event in $state goes to $cell', ({ event, state, cell }) => {
    const from = STATES[state];
    const { step, next } = stepCloudConnection(from, EVENTS[event]);

    if (cell === 'stay') {
      expect(step.kind).toBe('stay');
      expect(next).toBe(from);
    } else {
      expect(step).toEqual({ kind: 'move', to: cell });
      expect(next.kind).toBe(cell);
    }
  });

  test('a slow state names the answer it waits on, and follows the answer that is overdue now', () => {
    const slow = stepCloudConnection(STATES.synced, { kind: 'answer-overdue', on: 'listing' }).next;
    expect(slow).toEqual({ kind: 'slow', on: 'listing' });
    expect(cloudConnectionLabel(slow)).toBe('slow:listing');

    const now = stepCloudConnection(slow, { kind: 'answer-overdue', on: 'page' }).next;

    expect(cloudConnectionLabel(now)).toBe('slow:page');
  });

  test('only reconnecting and offline count as a lost connection', () => {
    const lost = (Object.keys(STATES) as CloudConnection[]).filter(cloudConnectionLost);

    expect(lost).toEqual(['reconnecting', 'offline']);
  });
});
