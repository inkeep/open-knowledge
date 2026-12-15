import type { Hocuspocus } from '@hocuspocus/server';
import { type AgentPresenceEntry, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AgentPresenceBroadcaster, BROADCASTER_EVICTION_MS } from './agent-presence.ts';
import { getMetrics, resetMetrics } from './metrics.ts';

function makeMockAwareness() {
  let state: Record<string, unknown> | null = null;
  return {
    getLocalState: () => state,
    setLocalState: (next: Record<string, unknown> | null) => {
      state = next;
    },
    _read: () => state,
  };
}

function makeMockHocuspocus(awareness: ReturnType<typeof makeMockAwareness> | null) {
  const docs = new Map<string, { awareness: typeof awareness }>();
  if (awareness) docs.set(SYSTEM_DOC_NAME, { awareness });
  return { documents: docs } as unknown as Hocuspocus;
}

function entry(over: Partial<AgentPresenceEntry> = {}): AgentPresenceEntry {
  return {
    displayName: 'Claude',
    icon: 'claude',
    color: '#D97757',
    currentDoc: 'foo.md',
    mode: 'writing',
    ts: Date.now(),
    ...over,
  };
}

describe('AgentPresenceBroadcaster', () => {
  let awareness: ReturnType<typeof makeMockAwareness>;
  let broadcaster: AgentPresenceBroadcaster;

  beforeEach(() => {
    awareness = makeMockAwareness();
    broadcaster = new AgentPresenceBroadcaster(makeMockHocuspocus(awareness));
  });

  test('getPresenceMap starts empty', () => {
    expect(broadcaster.getPresenceMap()).toEqual({});
  });

  test('setPresence writes a keyed entry', () => {
    const e = entry({ displayName: 'Claude', currentDoc: 'a.md' });
    broadcaster.setPresence('uuid-A', e);
    expect(broadcaster.getPresenceMap()).toEqual({ 'uuid-A': e });
  });

  test('an agent that sends its raw name is shown by its display name', () => {
    broadcaster.setPresence('uuid-A', { ...entry(), displayName: 'Claude Code' });
    expect(broadcaster.getPresenceMap()['uuid-A']?.displayName).toBe('Claude');
  });

  test('setPresence upserts existing agentId without clobbering other agents', () => {
    const base = Date.now();
    broadcaster.setPresence(
      'uuid-A',
      entry({ displayName: 'Claude', currentDoc: 'a.md', ts: base }),
    );
    broadcaster.setPresence(
      'uuid-B',
      entry({ displayName: 'Cursor', icon: 'cursor', currentDoc: 'b.md', ts: base + 100 }),
    );

    broadcaster.setPresence(
      'uuid-A',
      entry({ displayName: 'Claude', currentDoc: 'a2.md', ts: base + 200, mode: 'idle' }),
    );

    const map = broadcaster.getPresenceMap();
    expect(Object.keys(map).sort()).toEqual(['uuid-A', 'uuid-B']);
    expect(map['uuid-A'].currentDoc).toBe('a2.md');
    expect(map['uuid-A'].mode).toBe('idle');
    expect(map['uuid-A'].ts).toBe(base + 200);
    expect(map['uuid-B'].currentDoc).toBe('b.md');
    expect(map['uuid-B'].displayName).toBe('Cursor');
  });

  test('clearPresence removes only the target agentId', () => {
    const base = Date.now();
    broadcaster.setPresence('uuid-A', entry({ currentDoc: 'a.md', ts: base }));
    broadcaster.setPresence('uuid-B', entry({ currentDoc: 'b.md', ts: base + 100 }));

    broadcaster.clearPresence('uuid-A');

    const map = broadcaster.getPresenceMap();
    expect(Object.keys(map)).toEqual(['uuid-B']);
    expect(map['uuid-B'].currentDoc).toBe('b.md');
  });

  test('clearPresence on unknown agentId is a no-op', () => {
    const base = Date.now();
    broadcaster.setPresence('uuid-A', entry({ currentDoc: 'a.md', ts: base }));
    broadcaster.clearPresence('never-existed');

    expect(broadcaster.getPresenceMap()).toEqual({
      'uuid-A': entry({ currentDoc: 'a.md', ts: base }),
    });
  });

  test('touchMode updates mode + ts but preserves other fields', () => {
    broadcaster.setPresence(
      'uuid-A',
      entry({
        displayName: 'Claude',
        icon: 'claude',
        color: '#D97757',
        currentDoc: 'a.md',
        mode: 'writing',
        ts: Date.now(),
      }),
    );

    const before = Date.now();
    broadcaster.touchMode('uuid-A', 'idle');
    const after = Date.now();

    const map = broadcaster.getPresenceMap();
    expect(map['uuid-A'].displayName).toBe('Claude');
    expect(map['uuid-A'].icon).toBe('claude');
    expect(map['uuid-A'].color).toBe('#D97757');
    expect(map['uuid-A'].currentDoc).toBe('a.md');
    expect(map['uuid-A'].mode).toBe('idle');
    expect(map['uuid-A'].ts).toBeGreaterThanOrEqual(before);
    expect(map['uuid-A'].ts).toBeLessThanOrEqual(after);
  });

  test('touchMode is a no-op when the agent has no existing entry (never creates half-populated)', () => {
    broadcaster.setPresence('uuid-A', entry({ displayName: 'Claude', currentDoc: 'a.md' }));

    broadcaster.touchMode('uuid-ghost', 'writing');

    const map = broadcaster.getPresenceMap();
    expect(Object.keys(map)).toEqual(['uuid-A']);
    expect(map['uuid-ghost']).toBeUndefined();
  });

  test('bumpPresenceTs refreshes ts without changing other fields', () => {
    const start = Date.now();
    broadcaster.setPresence(
      'uuid-A',
      entry({
        displayName: 'Claude',
        icon: 'claude',
        color: '#D97757',
        currentDoc: 'a.md',
        mode: 'writing',
        ts: start,
      }),
    );

    const beforeBump = Date.now();
    broadcaster.bumpPresenceTs('uuid-A');
    const afterBump = Date.now();

    const map = broadcaster.getPresenceMap();
    expect(map['uuid-A'].displayName).toBe('Claude');
    expect(map['uuid-A'].icon).toBe('claude');
    expect(map['uuid-A'].color).toBe('#D97757');
    expect(map['uuid-A'].currentDoc).toBe('a.md');
    expect(map['uuid-A'].mode).toBe('writing');
    expect(map['uuid-A'].ts).toBeGreaterThanOrEqual(beforeBump);
    expect(map['uuid-A'].ts).toBeLessThanOrEqual(afterBump);
  });

  test('bumpPresenceTs is a no-op when the agent has no existing entry', () => {
    broadcaster.setPresence('uuid-A', entry({ displayName: 'Claude', currentDoc: 'a.md' }));
    broadcaster.bumpPresenceTs('uuid-ghost');
    const map = broadcaster.getPresenceMap();
    expect(Object.keys(map)).toEqual(['uuid-A']);
    expect(map['uuid-ghost']).toBeUndefined();
  });

  test('mutation failures increment agentPresenceMutationErrors counter (regression: silent-drop observability)', () => {
    resetMetrics();
    const throwingAwareness = {
      getLocalState: () => null,
      setLocalState: () => {
        throw new Error('simulated awareness teardown');
      },
    };
    const docs = new Map<string, { awareness: typeof throwingAwareness }>();
    docs.set(SYSTEM_DOC_NAME, { awareness: throwingAwareness });
    const failingBroadcaster = new AgentPresenceBroadcaster({
      documents: docs,
    } as unknown as Hocuspocus);

    expect(getMetrics().agentPresenceMutationErrors).toBe(0);
    failingBroadcaster.setPresence('uuid-fail', entry({ currentDoc: 'x.md' }));
    expect(getMetrics().agentPresenceMutationErrors).toBe(1);
    throwingAwareness.getLocalState = () => ({
      agentPresence: {
        'uuid-fail': entry({ currentDoc: 'x.md' }),
      },
    });
    failingBroadcaster.clearPresence('uuid-fail');
    expect(getMetrics().agentPresenceMutationErrors).toBe(2);
  });

  test('graceful no-op when __system__ document is missing', () => {
    const noopBroadcaster = new AgentPresenceBroadcaster(makeMockHocuspocus(null));
    noopBroadcaster.setPresence('uuid-A', entry({ currentDoc: 'foo.md' }));
    noopBroadcaster.clearPresence('uuid-A');
    noopBroadcaster.touchMode('uuid-A', 'idle');
    expect(noopBroadcaster.getPresenceMap()).toEqual({});
  });

  test('two agents coexist as separate map entries (bug-fix premise)', () => {
    const base = Date.now();
    broadcaster.setPresence(
      'uuid-A',
      entry({ displayName: 'Claude', icon: 'claude', currentDoc: 'a.md', ts: base }),
    );
    broadcaster.setPresence(
      'uuid-B',
      entry({ displayName: 'Cursor', icon: 'cursor', currentDoc: 'b.md', ts: base + 50 }),
    );

    const map = broadcaster.getPresenceMap();
    expect(Object.keys(map).length).toBe(2);
    expect(map['uuid-A'].displayName).toBe('Claude');
    expect(map['uuid-A'].currentDoc).toBe('a.md');
    expect(map['uuid-B'].displayName).toBe('Cursor');
    expect(map['uuid-B'].currentDoc).toBe('b.md');
  });

  test('setPresence preserves unrelated awareness fields on __system__ state', () => {
    awareness.setLocalState({ someOtherField: { v: 1 } });

    broadcaster.setPresence('uuid-A', entry({ currentDoc: 'a.md' }));

    const state = awareness._read() as {
      someOtherField?: { v: number };
      agentPresence?: Record<string, AgentPresenceEntry>;
    };
    expect(state.someOtherField).toEqual({ v: 1 });
    expect(state.agentPresence?.['uuid-A']).toBeDefined();
  });

  describe('expiry', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      broadcaster.destroy();
      vi.useRealTimers();
    });

    test('presence clears to a null state once every entry is older than the eviction window', () => {
      broadcaster = new AgentPresenceBroadcaster(makeMockHocuspocus(awareness));
      broadcaster.setPresence('uuid-A', entry());
      vi.advanceTimersByTime(BROADCASTER_EVICTION_MS - 1);
      expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['uuid-A']);
      vi.advanceTimersByTime(1);
      expect(awareness._read()).toBe(null);
    });

    test('a later change postpones the expiry and unrelated awareness fields survive it', () => {
      awareness.setLocalState({ cursor: { anchor: 1 } });
      broadcaster = new AgentPresenceBroadcaster(makeMockHocuspocus(awareness));
      broadcaster.setPresence('uuid-A', entry());
      vi.advanceTimersByTime(BROADCASTER_EVICTION_MS / 2);
      broadcaster.touchMode('uuid-A', 'idle');
      vi.advanceTimersByTime(BROADCASTER_EVICTION_MS / 2);
      expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['uuid-A']);
      vi.advanceTimersByTime(BROADCASTER_EVICTION_MS / 2);
      expect(awareness._read()).toEqual({ cursor: { anchor: 1 } });
    });

    test('an injected eviction window replaces the default one', () => {
      broadcaster = new AgentPresenceBroadcaster(makeMockHocuspocus(awareness), {
        evictionMs: 500,
      });
      broadcaster.setPresence('uuid-A', entry());
      vi.advanceTimersByTime(499);
      expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['uuid-A']);
      vi.advanceTimersByTime(1);
      expect(awareness._read()).toBe(null);
    });

    describe('while watched only', () => {
      let sockets: Map<object, object>;

      beforeEach(() => {
        sockets = new Map();
        broadcaster = new AgentPresenceBroadcaster(
          {
            documents: new Map([[SYSTEM_DOC_NAME, { awareness, connections: sockets }]]),
          } as unknown as Hocuspocus,
          { expiry: 'while-watched' },
        );
      });

      test('presence written with no socket on __system__ arms no expiry until a socket connects', () => {
        broadcaster.setPresence('uuid-A', entry());
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(BROADCASTER_EVICTION_MS);
        expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['uuid-A']);
        sockets.set({}, {});
        broadcaster.reviewExpiry();
        vi.advanceTimersByTime(0);
        expect(awareness._read()).toBe(null);
      });

      test('the last socket leaving disarms the expiry and a returning one re-arms what remains of the window', () => {
        const socket = {};
        sockets.set(socket, {});
        broadcaster.setPresence('uuid-A', entry());
        expect(vi.getTimerCount()).toBe(1);
        sockets.delete(socket);
        broadcaster.reviewExpiry();
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(BROADCASTER_EVICTION_MS / 2);
        sockets.set(socket, {});
        broadcaster.reviewExpiry();
        vi.advanceTimersByTime(BROADCASTER_EVICTION_MS / 2 - 1);
        expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['uuid-A']);
        vi.advanceTimersByTime(1);
        expect(awareness._read()).toBe(null);
      });
    });
  });

  test('setPresence opportunistically evicts entries beyond BROADCASTER_EVICTION_MS', () => {
    const now = Date.now();
    const ancientTs = now - (5_000 * 4 + 1_000);
    broadcaster.setPresence('uuid-A-ghost', entry({ currentDoc: 'a.md', ts: ancientTs }));
    broadcaster.setPresence('uuid-B-live', entry({ currentDoc: 'b.md', ts: now }));
    const map = broadcaster.getPresenceMap();
    expect(Object.keys(map)).toEqual(['uuid-B-live']);
  });

  test('setPresence does NOT evict the agent being set, even if its prior entry was stale', () => {
    const now = Date.now();
    const ancientTs = now - (5_000 * 4 + 1_000);
    broadcaster.setPresence('uuid-returning', entry({ currentDoc: 'old.md', ts: ancientTs }));
    broadcaster.setPresence('uuid-returning', entry({ currentDoc: 'new.md', ts: now }));
    const map = broadcaster.getPresenceMap();
    expect(map['uuid-returning'].currentDoc).toBe('new.md');
    expect(map['uuid-returning'].ts).toBe(now);
  });

  test('contract: handler try/finally pattern — throw between setPresence and transact reaches touchMode', () => {
    const agentId = 'uuid-throw-during-transact';
    const thrown: Error[] = [];
    try {
      broadcaster.setPresence(
        agentId,
        entry({ currentDoc: 'doc.md', mode: 'writing', ts: Date.now() }),
      );
      expect(broadcaster.getPresenceMap()[agentId].mode).toBe('writing');
      throw new Error('simulated transact failure (applyAgentMarkdownWrite throw)');
    } catch (err) {
      thrown.push(err as Error);
    } finally {
      broadcaster.touchMode(agentId, 'idle');
    }
    expect(thrown).toHaveLength(1);
    const map = broadcaster.getPresenceMap();
    expect(map[agentId].mode).toBe('idle');
    expect(map[agentId].currentDoc).toBe('doc.md');
  });

  test('contract: touchMode before any setPresence is a no-op (handler finally on pre-setPresence throw)', () => {
    const agentId = 'uuid-refactor-regression';
    try {
      throw new Error('simulated throw before setPresence');
    } catch {
    } finally {
      broadcaster.touchMode(agentId, 'idle');
    }
    const map = broadcaster.getPresenceMap();
    expect(map[agentId]).toBeUndefined();
  });

  test('principal-prefixed agentId is filtered at the broadcaster boundary (form-write writes never surface as agent presence)', () => {
    broadcaster.setPresence(
      'principal-deadbeef',
      entry({ displayName: 'Local User', currentDoc: 'a.md' }),
    );
    expect(broadcaster.getPresenceMap()).toEqual({});

    broadcaster.touchMode('principal-deadbeef', 'idle');
    expect(broadcaster.getPresenceMap()).toEqual({});

    broadcaster.bumpPresenceTs('principal-deadbeef');
    expect(broadcaster.getPresenceMap()).toEqual({});

    broadcaster.clearPresence('principal-deadbeef');
    expect(broadcaster.getPresenceMap()).toEqual({});

    broadcaster.setPresence('agent-real', entry({ currentDoc: 'b.md' }));
    expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['agent-real']);
    broadcaster.setPresence('principal-deadbeef', entry({ currentDoc: 'should-not-appear.md' }));
    expect(Object.keys(broadcaster.getPresenceMap())).toEqual(['agent-real']);
  });
});
