import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  ACTIVITY_TTL_MS,
  changedBlockRange,
  evictStaleEntries,
  hasNewEntries,
  latestActivityEntry,
} from './activity.ts';

describe('changedBlockRange', () => {
  test('identical block lists → null', () => {
    expect(changedBlockRange(['a', 'b'], ['a', 'b'])).toBeNull();
    expect(changedBlockRange([], [])).toBeNull();
  });

  test('append → only the new tail blocks (not the whole doc)', () => {
    expect(changedBlockRange(['a', 'b'], ['a', 'b', 'c'])).toEqual({ from: 2, to: 3 });
    expect(changedBlockRange(['a', 'b'], ['a', 'b', 'c', 'd'])).toEqual({ from: 2, to: 4 });
  });

  test('a whole-body replace that only appends collapses to the appended tail', () => {
    expect(changedBlockRange(['heading', 'intro'], ['heading', 'intro', 'new-section'])).toEqual({
      from: 2,
      to: 3,
    });
  });

  test('prepend → the leading blocks', () => {
    expect(changedBlockRange(['b', 'c'], ['a', 'b', 'c'])).toEqual({ from: 0, to: 1 });
  });

  test('an edited middle block is bounded to that block', () => {
    expect(changedBlockRange(['a', 'b', 'c'], ['a', 'B', 'c'])).toEqual({ from: 1, to: 2 });
  });

  test('empty before → the whole after', () => {
    expect(changedBlockRange([], ['a', 'b'])).toEqual({ from: 0, to: 2 });
  });

  test('pure deletion → null (no new block to flash)', () => {
    expect(changedBlockRange(['a', 'b', 'c'], ['a', 'c'])).toBeNull();
    expect(changedBlockRange(['a', 'b'], ['a'])).toBeNull();
  });

  test('delete-and-replace still reports the changed block', () => {
    expect(changedBlockRange(['a', 'b', 'c'], ['a', 'X'])).toEqual({ from: 1, to: 2 });
  });
});

describe('evictStaleEntries', () => {
  test('evicts expired entries and keeps fresh ones when a peer stored values without a usable timestamp', () => {
    const activity = new Y.Doc().getMap<unknown>('agent-flash');
    const now = Date.now();
    activity.set('expired', { agentId: 'expired', timestamp: now - ACTIVITY_TTL_MS - 10_000 });
    activity.set('fresh', { agentId: 'fresh', timestamp: now });
    activity.set('null-value', null);
    activity.set('no-timestamp', { agentId: 'no-timestamp' });
    activity.set('text-value', 'not an entry');

    evictStaleEntries(activity);

    expect([...activity.keys()].sort()).toEqual([
      'fresh',
      'no-timestamp',
      'null-value',
      'text-value',
    ]);
  });
});

describe('hasNewEntries', () => {
  test('an entry the reader has not seen counts as new activity while it is within the TTL', () => {
    const activity = new Y.Doc().getMap<unknown>('agent-flash');
    const now = Date.now();
    activity.set('agent', { agentId: 'agent', timestamp: now });

    expect(hasNewEntries(activity, now - 5_000)).toBe(true);
  });

  test('an unseen entry that expired before it was delivered is not new activity', () => {
    const activity = new Y.Doc().getMap<unknown>('agent-flash');
    const written = Date.now() - ACTIVITY_TTL_MS - 10_000;
    activity.set('agent', { agentId: 'agent', timestamp: written });

    expect(hasNewEntries(activity, written - 5_000)).toBe(false);
    expect([...activity.keys()]).toEqual(['agent']);
  });

  const peerValuesWithoutANumericTimestamp: [string, (now: number) => unknown][] = [
    ['a null value', () => null],
    ['a bigint timestamp', (now) => ({ agentId: 'peer', timestamp: BigInt(now) })],
    ['a numeric string timestamp', (now) => ({ agentId: 'peer', timestamp: String(now) })],
  ];

  test.each(peerValuesWithoutANumericTimestamp)(
    'a fresh entry stored after %s still counts as new activity',
    (_label, malformed) => {
      const activity = new Y.Doc().getMap<unknown>('agent-flash');
      const now = Date.now();
      activity.set('malformed', malformed(now));
      activity.set('fresh', { agentId: 'agent', timestamp: now });
      expect([...activity.keys()]).toEqual(['malformed', 'fresh']);

      expect(hasNewEntries(activity, now - 5_000)).toBe(true);
      expect([...activity.keys()]).toEqual(['malformed', 'fresh']);
    },
  );

  test.each(peerValuesWithoutANumericTimestamp)(
    '%s alone is not new activity',
    (_label, malformed) => {
      const activity = new Y.Doc().getMap<unknown>('agent-flash');
      const now = Date.now();
      activity.set('malformed', malformed(now));

      expect(hasNewEntries(activity, now - 5_000)).toBe(false);
      expect([...activity.keys()]).toEqual(['malformed']);
    },
  );
});

describe('latestActivityEntry', () => {
  test('selects the newest entry with a numeric timestamp and skips peer values without one', () => {
    const activity = new Y.Doc().getMap<unknown>('agent-flash');
    const now = Date.now();
    activity.set('older', { agentId: 'older', timestamp: now - 1_000, type: 'insert' });
    activity.set('null-value', null);
    activity.set('bigint', { agentId: 'bigint', timestamp: BigInt(now + 5_000) });
    activity.set('text', { agentId: 'text', timestamp: String(now + 5_000) });
    activity.set('newest', { agentId: 'newest', timestamp: now, type: 'replace' });

    expect(latestActivityEntry(activity)).toEqual({
      agentId: 'newest',
      timestamp: now,
      type: 'replace',
    });
  });

  test('finds no entry when no value has a numeric timestamp', () => {
    const activity = new Y.Doc().getMap<unknown>('agent-flash');
    activity.set('null-value', null);
    activity.set('no-timestamp', { agentId: 'no-timestamp' });

    expect(latestActivityEntry(activity)).toBeUndefined();
  });
});
