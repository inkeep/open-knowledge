import './idb-preload';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import {
  followLocalBrainServer,
  type ReopenPauses,
} from '../../src/cloud-web/desktop-window/follow-local-brain-server';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import {
  cliFetch,
  createRestartableServer,
  pollUntil,
  type RestartableServer,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  const results = await Promise.allSettled(
    cleanups
      .splice(0)
      .reverse()
      .map(async (cleanup) => cleanup()),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
});

test('only provider authentication resets the reopen backoff', async () => {
  const servers: RestartableServer[] = [];
  const roots = new Set<string>();
  const scheduled: Array<{ run: () => void; handle: ReturnType<typeof setTimeout> }> = [];
  let session: CollaborationSession | undefined;
  let pool: ProviderPool | undefined;
  let stopFollowing = () => {};
  const finalOpen = Promise.withResolvers<{ kind: 'stopped-waiting' }>();
  cleanups.push(async () => {
    stopFollowing();
    finalOpen.resolve({ kind: 'stopped-waiting' });
    for (const item of scheduled) clearTimeout(item.handle);
    await pool?.awaitMismatchSettled();
    pool?.dispose();
    session?.dispose();
    const stopped = await Promise.allSettled(servers.map((server) => server.shutdown()));
    for (const result of stopped) if (result.status === 'rejected') throw result.reason;
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  const start = async (contentDir?: string, port?: number) => {
    const server = await createRestartableServer({ keepContentDir: true, contentDir, port });
    servers.push(server);
    if (contentDir === undefined) roots.add(dirname(server.contentDir));
    return server;
  };
  const a = await start();
  const bBefore = await start();
  const { projectId: brainId } = z
    .object({ projectId: z.string() })
    .parse(await (await cliFetch(`http://127.0.0.1:${a.port}/v1/brains/local/bootstrap`)).json());
  const documentPath = `follow-auth-${randomUUID()}.md`;
  writeFileSync(join(a.contentDir, documentPath), '# First brain\n');
  writeFileSync(join(bBefore.contentDir, documentPath), '# Second brain\n');
  await bBefore.shutdown();
  session = new CollaborationSession(
    `ws://127.0.0.1:${a.port}/collab`,
    new CollaborationLifecycle(),
    {
      localBrainId: brainId,
      websocket: { WebSocketPolyfill: WebSocket },
    },
  );
  pool = new ProviderPool(2, session.url, { session });
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Missing followed page');
  pool.setActive(documentPath);
  await pollUntil(
    () => entry.provider.isSynced,
    10000,
    25,
    'initial provider authenticated and synced',
  );
  const delays: number[] = [];
  const pauses: ReopenPauses = {
    setTimeout(run, ms) {
      delays.push(ms);
      const handle = setTimeout(() => {}, 120000);
      scheduled.push({ run, handle });
      return handle;
    },
    clearTimeout,
  };
  let opens = 0;
  let holdFirst = true;
  let holdFinal = false;
  const firstOpen = Promise.withResolvers<void>();
  stopFollowing = followLocalBrainServer(
    session,
    pool,
    {
      server: `http://127.0.0.1:${a.port}`,
      async reopen() {
        opens += 1;
        if (holdFinal) return finalOpen.promise;
        if (holdFirst) await firstOpen.promise;
        return { kind: 'ready', origin: `http://127.0.0.1:${a.port}` };
      },
      holdRequests: () => () => {},
      readAgain: () => {},
      moveTo: () => {
        throw new Error('Unexpected address change');
      },
      fail: () => {
        throw new Error('Unexpected opening failure');
      },
    },
    pauses,
  );
  await a.shutdown();
  await pollUntil(() => opens === 1, 10000, 25, 'first loss reopens immediately');
  expect(delays).toEqual([]);
  const b = await start(bBefore.contentDir, a.port);
  holdFirst = false;
  firstOpen.resolve();
  await expect.poll(() => delays[0], { timeout: 10000 }).toBe(1000);
  expect(delays).toEqual([1000]);
  const first = scheduled.shift();
  if (first === undefined) throw new Error('Missing first reopen');
  clearTimeout(first.handle);
  first.run();
  await pollUntil(
    () => scheduled.length === 1,
    10000,
    25,
    'repeated refused connection waits longer',
  );
  expect(delays).toEqual([1000, 2000]);
  await b.shutdown();
  const restoredA = await start(a.contentDir, a.port);
  const second = scheduled.shift();
  if (second === undefined) throw new Error('Missing second reopen');
  clearTimeout(second.handle);
  second.run();
  await pollUntil(
    () => entry.provider.isAuthenticated && entry.provider.isSynced,
    10000,
    25,
    'own brain authenticated again',
  );
  expect(opens).toBe(3);
  holdFinal = true;
  await restoredA.shutdown();
  await pollUntil(() => opens === 4, 10000, 25, 'loss after authentication reopens immediately');
  expect(delays).toEqual([1000, 2000]);
}, 120000);
