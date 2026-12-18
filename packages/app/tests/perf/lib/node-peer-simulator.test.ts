import { afterEach, describe, expect, test, vi } from 'vitest';
import { createNodePeerSimulator, type NodePeerSimulatorHandle } from './node-peer-simulator.ts';

const DUMMY_PORT = 1;

let active: NodePeerSimulatorHandle | null = null;

afterEach(async () => {
  if (active) {
    await active.stop();
    active = null;
  }
});

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('createNodePeerSimulator — factory shape', () => {
  test('count > 0 spawns N peers; handle exposes count', () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-shape-3',
      count: 3,
      typingProfile: { kind: 'human', iki: 100, burstMs: 1000, pauseMs: 1000 },
    });
    expect(active.count).toBe(3);
  });

  test('count = 0 produces a no-op handle', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-zero',
      count: 0,
      typingProfile: { kind: 'human', iki: 100, burstMs: 1000, pauseMs: 1000 },
    });
    expect(active.count).toBe(0);
    expect(active.getFireCounts()).toEqual({});
    active.start();
    await wait(50);
    expect(active.getFireCounts()).toEqual({});
  });

  test('negative count throws', () => {
    expect(() =>
      createNodePeerSimulator({
        port: DUMMY_PORT,
        documentPath: 'test-neg',
        count: -1,
        typingProfile: { kind: 'human', iki: 100, burstMs: 1000, pauseMs: 1000 },
      }),
    ).toThrow();
  });
});

describe('createNodePeerSimulator — start() drives writes', () => {
  test('agent profile: every peer fires N writes within `count × writeIntervalMs` window', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-agent-fires',
      count: 2,
      typingProfile: { kind: 'agent', writeIntervalMs: 30, chunkChars: 5 },
    });
    active.start();
    await wait(120);
    const counts = active.getFireCounts();
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBeGreaterThan(0);
  });

  test('human profile: peers fire during burst window', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-human-burst',
      count: 1,
      typingProfile: { kind: 'human', iki: 25, burstMs: 200, pauseMs: 500 },
    });
    active.start();
    await wait(120);
    const counts = active.getFireCounts();
    expect(counts[0]).toBeGreaterThan(0);
  });

  test('start() is idempotent — second call does not double the schedule', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-idempotent',
      count: 1,
      typingProfile: { kind: 'agent', writeIntervalMs: 30, chunkChars: 1 },
    });
    active.start();
    active.start();
    await wait(120);
    const counts = active.getFireCounts();
    expect(counts[0]).toBeLessThan(8);
  });
});

describe('createNodePeerSimulator — stop() teardown', () => {
  test('stop() cancels timers — no fires accumulate after stop resolves', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-stop-cancel',
      count: 1,
      typingProfile: { kind: 'agent', writeIntervalMs: 25, chunkChars: 1 },
    });
    active.start();
    await vi.waitFor(() => expect(active?.getFireCounts()[0]).toBeGreaterThan(0), {
      timeout: 2_000,
    });
    const beforeStop = active.getFireCounts()[0] ?? 0;
    expect(beforeStop).toBeGreaterThan(0);
    await active.stop();
    const justAfter = active.getFireCounts()[0] ?? 0;
    await wait(150);
    const wellAfter = active.getFireCounts()[0] ?? 0;
    expect(wellAfter).toBe(justAfter);
  });

  test('stop() is idempotent — second await resolves immediately', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-stop-idempotent',
      count: 1,
      typingProfile: { kind: 'agent', writeIntervalMs: 50, chunkChars: 1 },
    });
    active.start();
    await vi.waitFor(() => expect(active?.getFireCounts()[0]).toBeGreaterThan(0), {
      timeout: 2_000,
    });
    await active.stop();
    const nextMacrotask = new Promise<'macrotask'>((resolve) =>
      setImmediate(() => resolve('macrotask')),
    );
    const settled = await Promise.race([active.stop().then(() => 'stop' as const), nextMacrotask]);
    expect(settled).toBe('stop');
  });

  test('stop() before start() is safe (no timers to cancel)', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-stop-before-start',
      count: 2,
      typingProfile: { kind: 'agent', writeIntervalMs: 100, chunkChars: 1 },
    });
    await active.stop();
    expect(active.getFireCounts()[0]).toBe(0);
    expect(active.getFireCounts()[1]).toBe(0);
  });

  test('start() after stop() is a no-op (handle is terminal)', async () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-restart-blocked',
      count: 1,
      typingProfile: { kind: 'agent', writeIntervalMs: 25, chunkChars: 1 },
    });
    await active.stop();
    active.start();
    await wait(80);
    expect(active.getFireCounts()[0] ?? 0).toBe(0);
  });
});

describe('createNodePeerSimulator — getFireCounts shape', () => {
  test('returns one entry per peer index, all initially zero before start()', () => {
    active = createNodePeerSimulator({
      port: DUMMY_PORT,
      documentPath: 'test-counts-shape',
      count: 4,
      typingProfile: { kind: 'agent', writeIntervalMs: 100, chunkChars: 1 },
    });
    const c = active.getFireCounts();
    expect(c[0]).toBe(0);
    expect(c[1]).toBe(0);
    expect(c[2]).toBe(0);
    expect(c[3]).toBe(0);
  });
});
