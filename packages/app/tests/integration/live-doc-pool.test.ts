import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  __liveDocPoolSize,
  type AcquireLiveDocResult,
  acquireLiveDocProvider,
  disposeLiveDocPool,
  type LiveDocPoolEntry,
  releaseLiveDocProvider,
} from '../../src/editor/components/live-doc-pool.ts';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle.ts';
import { CollaborationSession } from '../../src/lib/collaboration-session.ts';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from './test-harness.ts';

let server: TestServer;
let collabUrl: string;
let session: CollaborationSession;

beforeAll(async () => {
  server = await createTestServer();
  collabUrl = `${server.wsUrl}/collab`;
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

beforeEach(() => {
  session = new CollaborationSession(collabUrl, new CollaborationLifecycle());
});

afterEach(() => {
  disposeLiveDocPool();
  session.dispose();
});

function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

function expectEntry(result: AcquireLiveDocResult): LiveDocPoolEntry {
  if (!result.ok) throw new Error(`acquire refused: ${result.reason}`);
  return result.entry;
}

describe('live-doc pool machinery', () => {
  test('two acquires on one key share a single entry; last release destroys it', async () => {
    const documentPath = `test-${crypto.randomUUID()}`;
    const first = expectEntry(acquireLiveDocProvider(documentPath, session));
    const second = expectEntry(acquireLiveDocProvider(documentPath, session));
    expect(second).toBe(first);
    expect(first.refcount).toBe(2);
    expect(__liveDocPoolSize()).toBe(1);

    releaseLiveDocProvider(documentPath, session);
    expect(__liveDocPoolSize()).toBe(1);
    expect(first.refcount).toBe(1);

    releaseLiveDocProvider(documentPath, session);
    expect(__liveDocPoolSize()).toBe(0);
    const third = expectEntry(acquireLiveDocProvider(documentPath, session));
    expect(third).not.toBe(first);
    releaseLiveDocProvider(documentPath, session);
  });

  test('syncs a real doc and fans live edits out to every subscriber', async () => {
    const client = await createTestClient(server.port);
    client.ytext.insert(0, 'first line');

    const entry = expectEntry(acquireLiveDocProvider(client.documentPath, session));

    let syncs = 0;
    let updates = 0;
    const unsubscribeA = entry.subscribe({ onSynced: () => syncs++, onUpdate: () => updates++ });
    let updatesB = 0;
    const unsubscribeB = entry.subscribe({ onSynced: () => {}, onUpdate: () => updatesB++ });

    await waitFor(() => entry.synced && entry.ySource.toString().includes('first line'));
    expect(syncs).toBeGreaterThanOrEqual(1);

    client.ytext.insert(client.ytext.length, '\nsecond line');
    await waitFor(() => entry.ySource.toString().includes('second line'));
    expect(updates).toBeGreaterThanOrEqual(1);
    expect(updatesB).toBeGreaterThanOrEqual(1);

    unsubscribeA();
    unsubscribeB();
    releaseLiveDocProvider(client.documentPath, session);
    await client.cleanup();
  });

  test('refuses the system document before constructing a provider', () => {
    expect(acquireLiveDocProvider('__system__', session)).toEqual({
      ok: false,
      reason: 'inadmissible',
    });
    expect(__liveDocPoolSize()).toBe(0);
  });
});
