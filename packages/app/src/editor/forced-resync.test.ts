import { describe, expect, test } from 'vitest';
import {
  QUIET_SOCKET_RESYNC_MS,
  resyncWhenDue,
  SETTLED_RESYNC_INTERVAL_MS,
  UNACKNOWLEDGED_RESYNC_MS,
} from './forced-resync';

const TICK_MS = 5_000;

function harness(initial: { synced: boolean; hasUnsyncedChanges: boolean }, eventDriven = false) {
  let onUnsyncedChanges: ((change: { number: number }) => void) | null = null;
  const signals = {
    ...initial,
    unsyncedChanges: initial.hasUnsyncedChanges ? 1 : 0,
    on: (_event: 'unsyncedChanges', listener: (change: { number: number }) => void) => {
      onUnsyncedChanges = listener;
    },
  };
  let clock = 1_000_000;
  let allowed = true;
  let lastInboundAt = clock;
  let chatty = true;
  const due = resyncWhenDue(
    signals,
    () => allowed,
    () => lastInboundAt,
    {
      now: () => clock,
      eventDriven: () => eventDriven,
    },
  );
  const ticks = (count: number): number => {
    let forced = 0;
    for (let tick = 0; tick < count; tick++) {
      clock += TICK_MS;
      if (chatty) lastInboundAt = clock;
      if (due()) {
        forced += 1;
        lastInboundAt = clock;
      }
    }
    return forced;
  };
  return {
    signals,
    ticks,
    silence: () => {
      chatty = false;
    },
    awaitFirstFrame: () => {
      chatty = false;
      lastInboundAt = 0;
    },
    due,
    advance: (ms: number) => {
      clock += ms;
    },
    pending: (count: number) => {
      signals.unsyncedChanges = count;
      signals.hasUnsyncedChanges = count > 0;
      onUnsyncedChanges?.({ number: count });
    },
    block: () => {
      allowed = false;
    },
    unblock: () => {
      allowed = true;
    },
  };
}

describe('forced resync policy', () => {
  test('a settled document resyncs once per settled interval, not on every tick', () => {
    const { ticks } = harness({ synced: true, hasUnsyncedChanges: false });
    const ticksPerInterval = SETTLED_RESYNC_INTERVAL_MS / TICK_MS;

    expect(ticks(ticksPerInterval - 1)).toBe(0);
    expect(ticks(1)).toBe(1);
    expect(ticks(ticksPerInterval * 3)).toBe(3);
  });

  test('a document whose handshake has not completed is retried on every tick', () => {
    const { ticks } = harness({ synced: false, hasUnsyncedChanges: false });

    expect(ticks(4)).toBe(4);
  });

  test('unacknowledged local updates are retried on every tick', () => {
    const { ticks } = harness({ synced: true, hasUnsyncedChanges: true });

    expect(ticks(4)).toBe(4);
  });

  test('once the gap closes the document falls back to the settled cadence', () => {
    const { signals, ticks } = harness({ synced: false, hasUnsyncedChanges: true });
    expect(ticks(2)).toBe(2);

    signals.synced = true;
    signals.hasUnsyncedChanges = false;

    expect(ticks(SETTLED_RESYNC_INTERVAL_MS / TICK_MS - 1)).toBe(0);
    expect(ticks(1)).toBe(1);
  });

  test('a resync the pool refuses is neither sent nor counted against the settled clock', () => {
    const { block, unblock, ticks } = harness({ synced: true, hasUnsyncedChanges: false });
    block();
    expect(ticks(SETTLED_RESYNC_INTERVAL_MS / TICK_MS)).toBe(0);

    unblock();

    expect(ticks(1)).toBe(1);
  });

  test('a settled document whose socket has gone quiet resyncs before the provider liveness timeout', () => {
    const { silence, ticks } = harness({ synced: true, hasUnsyncedChanges: false });
    silence();
    const ticksPerQuietWindow = QUIET_SOCKET_RESYNC_MS / TICK_MS;

    expect(ticks(ticksPerQuietWindow - 1)).toBe(0);
    expect(ticks(1)).toBe(1);
    expect(ticks(ticksPerQuietWindow * 3)).toBe(3);
  });

  test('a socket still waiting for its first frame is left to the settled cadence', () => {
    const { awaitFirstFrame, ticks } = harness({ synced: true, hasUnsyncedChanges: false });
    awaitFirstFrame();

    expect(ticks(SETTLED_RESYNC_INTERVAL_MS / TICK_MS - 1)).toBe(0);
  });
});

describe('event-driven forced resync for a hibernating server', () => {
  test('a settled document is never force-synced', () => {
    const { ticks } = harness({ synced: true, hasUnsyncedChanges: false }, true);

    expect(ticks((SETTLED_RESYNC_INTERVAL_MS / TICK_MS) * 5)).toBe(0);
  });

  test('a document whose handshake has not completed is retried on every tick', () => {
    const { ticks } = harness({ synced: false, hasUnsyncedChanges: false }, true);

    expect(ticks(4)).toBe(4);
  });

  test('an update is resynced only once it has waited unacknowledged for the threshold', () => {
    const { due, advance, pending } = harness({ synced: true, hasUnsyncedChanges: false }, true);
    pending(1);

    advance(UNACKNOWLEDGED_RESYNC_MS - 1);
    expect(due()).toBe(false);
    advance(1);
    expect(due()).toBe(true);
  });

  test('acknowledgements that keep arriving while typing hold the resync off', () => {
    const { due, advance, pending } = harness({ synced: true, hasUnsyncedChanges: false }, true);
    let forced = 0;
    pending(1);
    for (let keystroke = 0; keystroke < 20; keystroke++) {
      advance(1_000);
      pending(2);
      advance(1_000);
      pending(1);
      if (due()) forced += 1;
    }
    expect(forced).toBe(0);

    advance(UNACKNOWLEDGED_RESYNC_MS);
    expect(due()).toBe(true);
  });

  test('an update still unacknowledged after a resync is retried every interval', () => {
    const { ticks, pending } = harness({ synced: true, hasUnsyncedChanges: false }, true);
    pending(1);

    expect(ticks(3)).toBe(3);

    pending(0);
    expect(ticks(3)).toBe(0);
  });
});
