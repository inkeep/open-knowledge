import type { Document } from '@hocuspocus/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  type AgentDirectConnection,
  AgentSessionCapacityError,
  AgentSessionManager,
  applyAgentMarkdownWrite,
  applyAgentUndo,
} from './agent-sessions.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { getLogger as getNodeLogger } from './logger.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { setRuntimeLoggerFactory } from './runtime-logger.ts';

const docExtensions = createDocExtensions();

function createMockHocuspocus(options: { deferCreates?: boolean; holdDisconnects?: number } = {}) {
  const ydocs = new Map<string, Y.Doc>();
  const documents = new Map<string, Document>();
  const pendingReleases: Array<() => void> = [];
  const heldDisconnects: Array<() => void> = [];
  let disconnectsToHold = options.holdDisconnects ?? 0;
  const connections = new Map<string, number>();
  const loaded = new Set<string>();
  const connect = (docName: string): void => {
    connections.set(docName, (connections.get(docName) ?? 0) + 1);
    loaded.add(docName);
  };

  function makeDC(docName: string): AgentDirectConnection {
    let disconnected = false;
    let disconnectCalls = 0;
    connect(docName);
    let ydoc = ydocs.get(docName);
    if (!ydoc) {
      ydoc = new Y.Doc();
      ydocs.set(docName, ydoc);
    }
    const doc =
      documents.get(docName) ??
      ({
        name: docName,
        getText: (name: string) => ydoc.getText(name),
        getMap: (name: string) => ydoc.getMap(name),
        getXmlFragment: (name: string) => ydoc.getXmlFragment(name),
        transact: (fn: () => void, origin?: unknown) => ydoc.transact(fn, origin),
        on: ydoc.on.bind(ydoc),
        off: ydoc.off.bind(ydoc),
        getConnectionsCount: () => connections.get(docName) ?? 0,
      } as unknown as Document);
    documents.set(docName, doc);
    const dc: { document: Document | null } & Record<string, unknown> = {
      document: doc,
      disconnect: async () => {
        disconnectCalls += 1;
        if (dc.document === null) return;
        const remaining = connections.get(docName) ?? 0;
        if (remaining > 0) connections.set(docName, remaining - 1);
        if (disconnectsToHold > 0) {
          disconnectsToHold -= 1;
          await new Promise<void>((resolve) => {
            heldDisconnects.push(resolve);
          });
        }
        if ((connections.get(docName) ?? 0) === 0) loaded.delete(docName);
        dc.document = null;
        disconnected = true;
      },
      isDisconnected: () => disconnected,
      disconnectCalls: () => disconnectCalls,
      transact: () => {},
    };
    return dc as unknown as AgentDirectConnection;
  }

  return {
    documents,
    releaseAllPending(): void {
      for (const release of pendingReleases.splice(0)) release();
    },
    get heldDisconnectCount(): number {
      return heldDisconnects.length;
    },
    releaseHeldDisconnects(): void {
      for (const release of heldDisconnects.splice(0)) release();
    },
    releaseNextHeldDisconnect(): void {
      heldDisconnects.shift()?.();
    },
    openBrowserConnection(docName: string): void {
      connect(docName);
    },
    connectionCount(docName: string): number {
      return connections.get(docName) ?? 0;
    },
    isLoaded(docName: string): boolean {
      return loaded.has(docName);
    },
    openDirectConnection: async (docName: string): Promise<AgentDirectConnection> => {
      if (options.deferCreates) {
        await new Promise<void>((resolve) => {
          pendingReleases.push(resolve);
        });
      }
      return makeDC(docName);
    },
  };
}

describe('detached session retirement', () => {
  test('an idle replacement remains evictable while the old same-key lease is active', async () => {
    const hocuspocus = createMockHocuspocus();
    const manager = new AgentSessionManager(hocuspocus as never, {
      maxSessions: 2,
      minEvictableIdleMs: 0,
    });
    const started = Promise.withResolvers<AgentDirectConnection>();
    const resume = Promise.withResolvers<void>();
    const running = manager.withSessions(async (getSession) => {
      const old = await getSession('doc.md', 'agent-one');
      started.resolve(old.dc);
      await resume.promise;
      expect(old.dc.document).not.toBeNull();
    });
    try {
      const old = await started.promise;
      hocuspocus.documents.delete('doc.md');
      await manager.retireDetachedForDoc('doc.md');
      const current = await manager.withSessions((getSession) => getSession('doc.md', 'agent-one'));
      const other = await manager.getSession('other.md', 'agent-two');
      expect(other.dc.document).not.toBeNull();
      expect(current.dc.document).toBeNull();
      expect(old.document).not.toBeNull();
      expect(manager.liveSessionCount).toBe(2);
    } finally {
      resume.resolve();
      await running;
      await manager.closeAll();
    }
  });

  test('held retired records occupy capacity until their own final lease releases', async () => {
    const hocuspocus = createMockHocuspocus();
    const manager = new AgentSessionManager(hocuspocus as never, { maxSessions: 1 });
    const started = Promise.withResolvers<AgentDirectConnection>();
    const resume = Promise.withResolvers<void>();
    const running = manager.withSessions(async (getSession) => {
      const session = await getSession('doc.md', 'agent-one');
      started.resolve(session.dc);
      await resume.promise;
      expect(session.dc.document).not.toBeNull();
    });
    try {
      const oldConnection = await started.promise;
      hocuspocus.documents.delete('doc.md');
      expect(await manager.retireDetachedForDoc('doc.md')).toBe(1);
      expect(manager.hasSession('doc.md', 'agent-one')).toBe(false);
      expect(manager.liveSessionCount).toBe(1);
      await expect(manager.getSession('doc.md', 'agent-one')).rejects.toBeInstanceOf(
        AgentSessionCapacityError,
      );
      expect(oldConnection.document).not.toBeNull();
      resume.resolve();
      await running;
      expect(oldConnection.document).toBeNull();
      expect(manager.liveSessionCount).toBe(0);
      const current = await manager.getSession('doc.md', 'agent-one');
      expect(current.dc.document).toBe(hocuspocus.documents.get('doc.md'));
    } finally {
      resume.resolve();
      await running;
      await manager.closeAll();
    }
  });

  test('a lease pending delivery retains its retired connection through completion', async () => {
    const hocuspocus = createMockHocuspocus();
    const manager = new AgentSessionManager(hocuspocus as never);
    const created = Promise.withResolvers<AgentDirectConnection>();
    const deliver = Promise.withResolvers<void>();
    const getSession = manager.getSession.bind(manager);
    vi.spyOn(manager, 'getSession').mockImplementation(async (...args) => {
      const session = await getSession(...args);
      created.resolve(session.dc);
      await deliver.promise;
      return session;
    });
    const running = manager.withSessions(async (acquire) => {
      const session = await acquire('doc.md', 'agent-one');
      expect(session.dc.document).not.toBeNull();
    });
    try {
      const oldConnection = await created.promise;
      hocuspocus.documents.delete('doc.md');
      expect(await manager.retireDetachedForDoc('doc.md')).toBe(1);
      expect(oldConnection.document).not.toBeNull();
      deliver.resolve();
      await running;
      expect(oldConnection.document).toBeNull();
      expect(manager.liveSessionCount).toBe(0);
    } finally {
      deliver.resolve();
      await running;
      await manager.closeAll();
    }
  });
});

let mockHocuspocus: ReturnType<typeof createMockHocuspocus>;

beforeEach(() => {
  mockHocuspocus = createMockHocuspocus();
  resetMetrics();
});

afterEach(() => {
  vi.useRealTimers();
  resetMetrics();
});

describe('LRU-idle eviction at the session cap', () => {
  test('a burst of creates past the cap streams through instead of throwing 503', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 4,
      minEvictableIdleMs: 0,
    });

    for (let i = 0; i < 12; i++) {
      await manager.getSession(`burst-doc-${i}.md`, 'agent-burst');
      expect(manager.liveSessionCount).toBeLessThanOrEqual(4);
    }

    for (let i = 8; i < 12; i++) {
      expect(manager.hasSession(`burst-doc-${i}.md`, 'agent-burst')).toBe(true);
    }
    for (let i = 0; i < 8; i++) {
      expect(manager.hasSession(`burst-doc-${i}.md`, 'agent-burst')).toBe(false);
    }
    expect(manager.evictionCount).toBe(8);

    await manager.closeAll();
  });

  test('eviction picks the least-recently-used session — a getSession touch protects it', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 3,
      minEvictableIdleMs: 0,
    });

    await manager.getSession('doc-a.md', 'agent-lru');
    await manager.getSession('doc-b.md', 'agent-lru');
    await manager.getSession('doc-c.md', 'agent-lru');

    await manager.getSession('doc-a.md', 'agent-lru');

    await manager.getSession('doc-d.md', 'agent-lru');

    expect(manager.hasSession('doc-b.md', 'agent-lru')).toBe(false);
    expect(manager.hasSession('doc-a.md', 'agent-lru')).toBe(true);
    expect(manager.hasSession('doc-c.md', 'agent-lru')).toBe(true);
    expect(manager.hasSession('doc-d.md', 'agent-lru')).toBe(true);

    await manager.closeAll();
  });

  test('a getLiveSession read also refreshes recency', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 3,
      minEvictableIdleMs: 0,
    });

    await manager.getSession('doc-a.md', 'agent-read');
    await manager.getSession('doc-b.md', 'agent-read');
    await manager.getSession('doc-c.md', 'agent-read');

    expect(manager.getLiveSession('doc-a.md', 'agent-read')).toBeDefined();

    await manager.getSession('doc-d.md', 'agent-read');

    expect(manager.hasSession('doc-b.md', 'agent-read')).toBe(false);
    expect(manager.hasSession('doc-a.md', 'agent-read')).toBe(true);

    await manager.closeAll();
  });

  test('sessions younger than the idle floor are never evicted — capacity error is preserved', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 2,
      minEvictableIdleMs: 60_000,
    });

    await manager.getSession('doc-a.md', 'agent-floor');
    await manager.getSession('doc-b.md', 'agent-floor');

    await expect(manager.getSession('doc-c.md', 'agent-floor')).rejects.toBeInstanceOf(
      AgentSessionCapacityError,
    );

    expect(manager.hasSession('doc-a.md', 'agent-floor')).toBe(true);
    expect(manager.hasSession('doc-b.md', 'agent-floor')).toBe(true);
    expect(manager.evictionCount).toBe(0);

    await manager.closeAll();
  });

  test('existing-session reuse at the cap neither evicts nor throws', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 2,
      minEvictableIdleMs: 0,
    });

    const a = await manager.getSession('doc-a.md', 'agent-reuse');
    await manager.getSession('doc-b.md', 'agent-reuse');

    const aAgain = await manager.getSession('doc-a.md', 'agent-reuse');
    expect(aAgain).toBe(a);
    expect(manager.evictionCount).toBe(0);
    expect(manager.liveSessionCount).toBe(2);

    await manager.closeAll();
  });

  test('eviction runs the disconnect teardown spine: DC disconnected, UM destroyed, entry removed', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 1,
      minEvictableIdleMs: 0,
    });

    const victim = await manager.getSession('doc-victim.md', 'agent-teardown');
    await manager.getSession('doc-new.md', 'agent-teardown');

    expect(manager.hasSession('doc-victim.md', 'agent-teardown')).toBe(false);
    expect((victim.dc as unknown as { isDisconnected: () => boolean }).isDisconnected()).toBe(true);
    expect(victim.um.undoStack.length).toBe(0);

    await manager.closeAll();
  });

  test('undo after eviction fails cleanly: hasSession is false and a fresh session has no undo stack', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 1,
      minEvictableIdleMs: 0,
    });

    const session = await manager.getSession('doc-undo.md', 'agent-undo-evict');
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(docExtensions, session.dc.document, '# Before eviction\n', 'replace');
    }, session.origin);
    session.um.stopCapturing();
    expect(session.um.undoStack.length).toBeGreaterThan(0);

    await manager.getSession('doc-other.md', 'agent-undo-evict');

    expect(manager.hasSession('doc-undo.md', 'agent-undo-evict')).toBe(false);

    const fresh = await manager.getSession('doc-undo.md', 'agent-undo-evict');
    expect(fresh).not.toBe(session);
    expect(fresh.um.undoStack.length).toBe(0);
    expect(applyAgentUndo(docExtensions, fresh, 'all').undone).toBe(false);
    expect(fresh.dc.document.getText('source').toString()).toBe('# Before eviction\n');

    await manager.closeAll();
  });

  test('writer identity is continuous across eviction: same session_id, fresh origin object', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 1,
      minEvictableIdleMs: 0,
    });

    const before = await manager.getSession('doc-attr.md', 'agent-85aabbcc');
    await manager.getSession('doc-fill.md', 'agent-85aabbcc');
    const after = await manager.getSession('doc-attr.md', 'agent-85aabbcc');

    expect(after.origin.context.session_id).toBe(before.origin.context.session_id);
    expect(after.origin.context.session_id).toBe('85aabbcc');
    expect(after.origin).not.toBe(before.origin);

    await manager.closeAll();
  });

  test('pending (in-flight) session creations are never evicted and hold their capacity slot', async () => {
    const deferred = createMockHocuspocus({ deferCreates: true });
    const manager = new AgentSessionManager(deferred as never, {
      maxSessions: 1,
      minEvictableIdleMs: 0,
    });

    const pending = manager.getSession('doc-pending.md', 'agent-pending');

    await expect(manager.getSession('doc-other.md', 'agent-pending')).rejects.toBeInstanceOf(
      AgentSessionCapacityError,
    );

    deferred.releaseAllPending();
    const session = await pending;
    expect(session.docName).toBe('doc-pending.md');
    expect(manager.hasSession('doc-pending.md', 'agent-pending')).toBe(true);

    await manager.closeAll();
  });

  test('a reserved slot is held against other new sessions and taken by its own session', async () => {
    const warning = vi.fn();
    setRuntimeLoggerFactory(() => ({
      error: vi.fn(),
      warn: warning,
      info: vi.fn(),
      debug: vi.fn(),
    }));
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 2,
      minEvictableIdleMs: 60_000,
    });
    let release: (() => void) | undefined;
    let releaseAgain: (() => void) | undefined;
    try {
      await manager.getSession('doc-held.md', 'agent-held');
      release = manager.reserveSlot('doc-new.md', 'agent-new');
      releaseAgain = manager.reserveSlot('doc-new.md', 'agent-new');
      expect(release).toBeDefined();
      expect(releaseAgain).toBeDefined();
      expect(manager.reserveSlot('doc-other.md', 'agent-other')).toBeUndefined();
      await expect(manager.getSession('doc-other.md', 'agent-other')).rejects.toBeInstanceOf(
        AgentSessionCapacityError,
      );
      expect(warning).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 2,
          cachedSessions: 1,
          pendingSessions: 0,
          retiredSessions: 0,
          reservedSlots: 1,
          requestedSlots: 1,
          occupiedSlots: 3,
        }),
        '[agent-session] session capacity reached, refusing new session',
      );
      await manager.getSession('doc-new.md', 'agent-new');
      expect(manager.liveSessionCount).toBe(2);
      expect(manager.evictionCount).toBe(0);
    } finally {
      setRuntimeLoggerFactory(getNodeLogger);
      release?.();
      releaseAgain?.();
      await manager.closeAll();
    }
  });

  test('evictions increment the in-process metrics counter', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 1,
      minEvictableIdleMs: 0,
    });

    expect(getMetrics().agentSessionEvictions).toBe(0);
    await manager.getSession('doc-m1.md', 'agent-metrics');
    await manager.getSession('doc-m2.md', 'agent-metrics');
    await manager.getSession('doc-m3.md', 'agent-metrics');
    expect(getMetrics().agentSessionEvictions).toBe(2);
    expect(manager.evictionCount).toBe(2);

    await manager.closeAll();
  });
});

describe('idle release', () => {
  test('closes sessions idle past the window while recently used ones stay open', async () => {
    vi.useFakeTimers();
    const manager = new AgentSessionManager(mockHocuspocus as never, { idleReleaseMs: 1_000 });
    await manager.getSession('doc-old.md', 'agent-idle');
    await vi.advanceTimersByTimeAsync(600);
    await manager.getSession('doc-new.md', 'agent-idle');
    await vi.advanceTimersByTimeAsync(500);
    expect(manager.hasSession('doc-old.md', 'agent-idle')).toBe(false);
    expect(manager.hasSession('doc-new.md', 'agent-idle')).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    expect(manager.liveSessionCount).toBe(0);
    expect(manager.idleReleaseCount).toBe(2);
    await manager.closeAll();
  });

  test('a session in use by a running operation is not released', async () => {
    vi.useFakeTimers();
    const manager = new AgentSessionManager(mockHocuspocus as never, { idleReleaseMs: 1_000 });
    const gate = Promise.withResolvers<void>();
    const running = manager.withSessions(async (getSession) => {
      await getSession('doc-busy.md', 'agent-busy');
      await gate.promise;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.hasSession('doc-busy.md', 'agent-busy')).toBe(true);
    gate.resolve();
    await running;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(manager.hasSession('doc-busy.md', 'agent-busy')).toBe(false);
    await manager.closeAll();
  });

  test('on demand arms no timer and releases idle sessions when a session is next used', async () => {
    vi.useFakeTimers();
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      idleReleaseMs: 1_000,
      idleReleaseSchedule: 'on-demand',
    });
    await manager.getSession('doc-old.md', 'agent-idle');
    await vi.advanceTimersByTimeAsync(600);
    await manager.getSession('doc-recent.md', 'agent-idle');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(manager.hasSession('doc-old.md', 'agent-idle')).toBe(true);
    await manager.getSession('doc-recent.md', 'agent-idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.hasSession('doc-old.md', 'agent-idle')).toBe(false);
    expect(manager.hasSession('doc-recent.md', 'agent-idle')).toBe(true);
    expect(manager.idleReleaseCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    await manager.closeAll();
  });

  test('a session re-created while its idle release is still disconnecting stays tracked and closes on closeAll', async () => {
    vi.useFakeTimers();
    const held = createMockHocuspocus({ holdDisconnects: 1 });
    const manager = new AgentSessionManager(held as never, {
      idleReleaseMs: 1_000,
      idleReleaseSchedule: 'on-demand',
    });
    const released = await manager.getSession('doc-back.md', 'agent-back');
    await vi.advanceTimersByTimeAsync(1_500);
    await manager.getSession('doc-other.md', 'agent-other');
    await vi.advanceTimersByTimeAsync(0);
    expect(held.heldDisconnectCount).toBe(1);
    expect(manager.hasSession('doc-back.md', 'agent-back')).toBe(false);
    const returned = await manager.getSession('doc-back.md', 'agent-back');
    expect(returned).not.toBe(released);
    held.releaseHeldDisconnects();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.hasSession('doc-back.md', 'agent-back')).toBe(true);
    expect(manager.getLiveSession('doc-back.md', 'agent-back')).toBe(returned);
    expect(manager.liveSessionCount).toBe(2);
    await manager.closeAll();
    expect((returned.dc as unknown as { isDisconnected: () => boolean }).isDisconnected()).toBe(
      true,
    );
    expect(manager.liveSessionCount).toBe(0);
  });

  test('a stale idle session behind a newer busy one is released rather than swept for again without end', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      idleReleaseMs: 1_000,
      idleReleaseSchedule: 'on-demand',
    });
    const gate = Promise.withResolvers<void>();
    const running = manager.withSessions(async (getSession) => {
      await getSession('doc-busy.md', 'agent-busy');
      await gate.promise;
    });
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(5_000);
    await manager.getSession('doc-stale.md', 'agent-stale');
    vi.setSystemTime(6_500);
    await manager.getSession('doc-fresh.md', 'agent-fresh');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.hasSession('doc-stale.md', 'agent-stale')).toBe(false);
    expect(manager.hasSession('doc-busy.md', 'agent-busy')).toBe(true);
    expect(manager.hasSession('doc-fresh.md', 'agent-fresh')).toBe(true);
    gate.resolve();
    await running;
    await manager.closeAll();
  });

  test('without a release window sessions stay open indefinitely', async () => {
    vi.useFakeTimers();
    const manager = new AgentSessionManager(mockHocuspocus as never);
    await manager.getSession('doc-kept.md', 'agent-kept');
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(manager.hasSession('doc-kept.md', 'agent-kept')).toBe(true);
    await manager.closeAll();
  });

  test('evictIdleUntil frees idle sessions until the condition holds and reports when it cannot', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 8,
      minEvictableIdleMs: 0,
    });
    for (const name of ['a', 'b', 'c']) await manager.getSession(`doc-${name}.md`, 'agent-room');
    await expect(manager.evictIdleUntil(() => manager.liveSessionCount <= 1)).resolves.toBe(true);
    expect(manager.hasSession('doc-c.md', 'agent-room')).toBe(true);
    await expect(manager.evictIdleUntil(() => manager.liveSessionCount < 0)).resolves.toBe(false);
    await manager.closeAll();
  });

  test('making room for a document evicts only idle sessions whose document would unload', async () => {
    const manager = new AgentSessionManager(mockHocuspocus as never, {
      maxSessions: 8,
      minEvictableIdleMs: 0,
    });
    await manager.getSession('doc-open-in-browser.md', 'agent-room');
    await manager.getSession('doc-shared.md', 'agent-one');
    await manager.getSession('doc-shared.md', 'agent-two');
    await manager.getSession('doc-alone.md', 'agent-room');
    mockHocuspocus.openBrowserConnection('doc-open-in-browser.md');

    await expect(
      manager.unloadIdleDocumentsUntil(() => mockHocuspocus.connectionCount('doc-shared.md') === 0),
    ).resolves.toBe(true);
    expect(manager.hasSession('doc-shared.md', 'agent-one')).toBe(false);
    expect(manager.hasSession('doc-shared.md', 'agent-two')).toBe(false);
    expect(manager.hasSession('doc-alone.md', 'agent-room')).toBe(true);
    expect(manager.hasSession('doc-open-in-browser.md', 'agent-room')).toBe(true);

    await expect(manager.unloadIdleDocumentsUntil(() => false)).resolves.toBe(false);
    expect(manager.hasSession('doc-alone.md', 'agent-room')).toBe(false);
    expect(manager.hasSession('doc-open-in-browser.md', 'agent-room')).toBe(true);
    expect(manager.liveSessionCount).toBe(1);
    await manager.closeAll();
  });

  test.each([0, -1, 1.5])('rejects an idle release window of %s', (idleReleaseMs) => {
    expect(() => new AgentSessionManager(mockHocuspocus as never, { idleReleaseMs })).toThrow(
      /idleReleaseMs/,
    );
  });
});

describe('concurrent teardown', () => {
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const disconnectCalls = (session: { dc: unknown }): number =>
    (session.dc as { disconnectCalls: () => number }).disconnectCalls();
  const oneRound = () => {
    let rounds = 0;
    return () => rounds++ > 0;
  };

  test('an agent that returns to a document being unloaded gets a live session the unload leaves alone', async () => {
    const hocuspocus = createMockHocuspocus({ holdDisconnects: 1 });
    const manager = new AgentSessionManager(hocuspocus as never, {
      maxSessions: 8,
      minEvictableIdleMs: 0,
    });
    const first = await manager.getSession('doc-x.md', 'agent-one');
    const second = await manager.getSession('doc-x.md', 'agent-two');
    const unloading = manager.unloadIdleDocumentsUntil(oneRound());
    await settle();
    expect(hocuspocus.heldDisconnectCount).toBe(1);
    const gate = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<typeof second>();
    const writing = manager.withSessions(async (getSession) => {
      returned.resolve(await getSession('doc-x.md', 'agent-two'));
      await gate.promise;
    });
    const live = await returned.promise;
    hocuspocus.releaseHeldDisconnects();
    await unloading;
    expect(live).not.toBe(second);
    expect(disconnectCalls(live)).toBe(0);
    expect(manager.getLiveSession('doc-x.md', 'agent-two')).toBe(live);
    expect([first, second].map(disconnectCalls)).toEqual([1, 1]);
    expect(hocuspocus.connectionCount('doc-x.md')).toBe(1);
    expect(hocuspocus.isLoaded('doc-x.md')).toBe(true);
    gate.resolve();
    await writing;
    await manager.closeAll();
    expect(hocuspocus.isLoaded('doc-x.md')).toBe(false);
  });

  test('two evictors unloading one document disconnect each session once and keep a live connection counted', async () => {
    const hocuspocus = createMockHocuspocus({ holdDisconnects: 2 });
    const manager = new AgentSessionManager(hocuspocus as never, {
      maxSessions: 8,
      minEvictableIdleMs: 0,
    });
    const sessions = [
      await manager.getSession('doc-x.md', 'agent-one'),
      await manager.getSession('doc-x.md', 'agent-two'),
    ];
    const first = manager.unloadIdleDocumentsUntil(oneRound());
    await settle();
    const second = manager.unloadIdleDocumentsUntil(oneRound());
    await settle();
    hocuspocus.openBrowserConnection('doc-x.md');
    hocuspocus.releaseNextHeldDisconnect();
    await settle();
    hocuspocus.releaseHeldDisconnects();
    await Promise.all([first, second]);
    expect(sessions.map(disconnectCalls)).toEqual([1, 1]);
    expect(hocuspocus.connectionCount('doc-x.md')).toBe(1);
    expect(hocuspocus.isLoaded('doc-x.md')).toBe(true);
    expect(manager.liveSessionCount).toBe(0);
    expect(manager.evictionCount).toBe(2);
    await manager.closeAll();
  });

  test('an idle sweep during a document close leaves the closing sessions to the close', async () => {
    vi.useFakeTimers();
    const hocuspocus = createMockHocuspocus({ holdDisconnects: 1 });
    const manager = new AgentSessionManager(hocuspocus as never, {
      idleReleaseMs: 1_000,
      idleReleaseSchedule: 'on-demand',
    });
    const sessions = [
      await manager.getSession('doc-x.md', 'agent-one'),
      await manager.getSession('doc-x.md', 'agent-two'),
    ];
    hocuspocus.openBrowserConnection('doc-x.md');
    await vi.advanceTimersByTimeAsync(1_500);
    const closing = manager.closeAllForDoc('doc-x.md');
    await vi.advanceTimersByTimeAsync(0);
    manager.reviewIdleRelease();
    await vi.advanceTimersByTimeAsync(0);
    hocuspocus.releaseHeldDisconnects();
    await closing;
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.map(disconnectCalls)).toEqual([1, 1]);
    expect(hocuspocus.connectionCount('doc-x.md')).toBe(1);
    expect(hocuspocus.isLoaded('doc-x.md')).toBe(true);
    expect(manager.idleReleaseCount).toBe(0);
    await manager.closeAll();
  });

  test('closing a document waits for its sessions that an eviction is still disconnecting', async () => {
    const hocuspocus = createMockHocuspocus({ holdDisconnects: 1 });
    const manager = new AgentSessionManager(hocuspocus as never, {
      maxSessions: 8,
      minEvictableIdleMs: 0,
    });
    const session = await manager.getSession('doc-x.md', 'agent-one');
    const evicting = manager.unloadIdleDocumentsUntil(oneRound());
    await settle();
    let closed = false;
    const closing = manager.closeAllForDoc('doc-x.md').then(() => {
      closed = true;
    });
    await settle();
    expect(closed).toBe(false);
    hocuspocus.releaseHeldDisconnects();
    await Promise.all([evicting, closing]);
    expect(disconnectCalls(session)).toBe(1);
    expect(hocuspocus.isLoaded('doc-x.md')).toBe(false);
  });
});

describe('staged publication admission for a multi-page command', () => {
  test('a command visiting a new page first keeps the session of a page it reuses', async () => {
    const manager = new AgentSessionManager(createMockHocuspocus() as never, {
      maxSessions: 2,
      minEvictableIdleMs: 0,
    });
    try {
      const reused = await manager.getSession('doc-b.md', 'agent-shell');
      await manager.getSession('doc-c.md', 'agent-other');

      const release = await manager.reserveStagedPublications(
        ['doc-a.md', 'doc-b.md'],
        'agent-shell',
        undefined,
      );
      release();

      expect(manager.getLiveSession('doc-b.md', 'agent-shell')).toBe(reused);
      expect(manager.hasSession('doc-c.md', 'agent-other')).toBe(false);
      expect(manager.evictionCount).toBe(1);
    } finally {
      await manager.closeAll();
    }
  });

  test('a command the pool cannot admit is refused before any session is evicted', async () => {
    const manager = new AgentSessionManager(createMockHocuspocus() as never, {
      maxSessions: 1,
      minEvictableIdleMs: 0,
    });
    try {
      const bystander = await manager.getSession('doc-x.md', 'agent-other');

      await expect(
        manager.reserveStagedPublications(['doc-a.md', 'doc-b.md'], 'agent-shell', undefined),
      ).rejects.toBeInstanceOf(AgentSessionCapacityError);

      expect(manager.getLiveSession('doc-x.md', 'agent-other')).toBe(bystander);
      expect(manager.evictionCount).toBe(0);
    } finally {
      await manager.closeAll();
    }
  });
});
