import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import {
  createRestartableServer,
  pollUntil,
  type RestartableServer,
  withServerRestart,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 30_000);

interface CountedSession {
  readonly lifecycle: CollaborationLifecycle;
  readonly session: CollaborationSession;
  readonly pool: ProviderPool;
  socketsOpened(): number;
}

function dropLikeABrowserSocket(): void {}

function openDocument(server: RestartableServer, documentPath: string): CountedSession {
  const url = `ws://127.0.0.1:${server.port}/collab`;
  let opened = 0;
  class CountedSocket extends WebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols);
      this.on('error', dropLikeABrowserSocket);
      opened += 1;
    }
  }
  const lifecycle = new CollaborationLifecycle();
  const session = new CollaborationSession(url, lifecycle, {
    websocket: { WebSocketPolyfill: CountedSocket },
  });
  const pool = new ProviderPool(3, url, { session });
  cleanups.push(() => {
    pool.dispose();
    session.dispose();
  });
  pool.open(documentPath);
  pool.setActive(documentPath);
  return { lifecycle, session, pool, socketsOpened: () => opened };
}

const synced = (opened: CountedSession) => opened.pool.getActive()?.provider.isSynced === true;

describe('a session held after its server goes away', () => {
  test('opens no socket to its address until released, while an unheld session reconnects by itself', async () => {
    let server = await createRestartableServer();
    cleanups.push(() => server.shutdown());
    writeFileSync(join(server.contentDir, 'held.md'), '# Held\n', 'utf-8');
    writeFileSync(join(server.contentDir, 'unheld.md'), '# Unheld\n', 'utf-8');
    const held = openDocument(server, 'held.md');
    const unheld = openDocument(server, 'unheld.md');
    await pollUntil(() => synced(held) && synced(unheld), 10_000, 50, 'both sessions synced');

    const socketsAtLoss: number[] = [];
    cleanups.push(held.session.holdOnLoss(() => socketsAtLoss.push(held.socketsOpened())));

    server = await withServerRestart(unheld.session.websocket, () =>
      server.killAndRestartOnSamePort({ downtimeMs: 2_500 }),
    );
    cleanups.push(() => server.shutdown());
    await pollUntil(() => synced(unheld), 15_000, 50, 'the unheld session reconnected');

    expect(socketsAtLoss).toHaveLength(1);
    expect(held.socketsOpened()).toBe(socketsAtLoss[0]);
    expect(synced(held)).toBe(false);

    held.session.releaseHold();
    await pollUntil(() => synced(held), 15_000, 50, 'the held session reconnected once released');
    expect(held.socketsOpened()).toBeGreaterThan(socketsAtLoss[0] ?? 0);
  }, 45_000);

  test('a connection attempt refused after a release is a loss again, and the session then opens no further socket', async () => {
    const server = await createRestartableServer();
    cleanups.push(() => server.shutdown());
    writeFileSync(join(server.contentDir, 'refused.md'), '# Refused\n', 'utf-8');
    writeFileSync(join(server.contentDir, 'retrying.md'), '# Retrying\n', 'utf-8');
    const held = openDocument(server, 'refused.md');
    const unheld = openDocument(server, 'retrying.md');
    await pollUntil(() => synced(held) && synced(unheld), 10_000, 50, 'both sessions synced');
    const socketsAtLoss: number[] = [];
    cleanups.push(held.session.holdOnLoss(() => socketsAtLoss.push(held.socketsOpened())));

    server.killNetwork();
    await server.exited;
    await pollUntil(() => socketsAtLoss.length === 1, 5_000, 25, 'the first loss');
    held.session.releaseHold();
    await pollUntil(() => socketsAtLoss.length === 2, 10_000, 25, 'the refused attempt held again');
    const unheldAtSecondLoss = unheld.socketsOpened();
    await pollUntil(
      () => unheld.socketsOpened() >= unheldAtSecondLoss + 2,
      15_000,
      50,
      'the unheld session kept retrying the same address',
    );

    expect(socketsAtLoss).toHaveLength(2);
    expect(held.socketsOpened()).toBe(socketsAtLoss[1]);
  }, 45_000);

  test('a session the page paused while hidden asks to open again when shown, and opens no socket until released', async () => {
    const server = await createRestartableServer();
    cleanups.push(() => server.shutdown());
    writeFileSync(join(server.contentDir, 'paused.md'), '# Paused\n', 'utf-8');
    const opened = openDocument(server, 'paused.md');
    await pollUntil(() => synced(opened), 10_000, 50, 'the session synced');
    const socketsAtLoss: number[] = [];
    cleanups.push(opened.session.holdOnLoss(() => socketsAtLoss.push(opened.socketsOpened())));
    opened.lifecycle.setEnabled(true);

    opened.lifecycle.suspendNow();
    await pollUntil(() => !synced(opened), 5_000, 50, 'the paused session disconnected');
    expect(socketsAtLoss).toEqual([]);
    const socketsWhilePaused = opened.socketsOpened();
    opened.lifecycle.resume();

    await pollUntil(() => socketsAtLoss.length === 1, 5_000, 25, 'the shown session asked');
    expect(opened.socketsOpened()).toBe(socketsWhilePaused);
    expect(synced(opened)).toBe(false);
    opened.session.releaseHold();
    await pollUntil(() => synced(opened), 10_000, 50, 'the released session reconnected');
  }, 30_000);

  test('a session whose identity was withdrawn asks to open again when it is restored, and opens no socket until released', async () => {
    const server = await createRestartableServer();
    cleanups.push(() => server.shutdown());
    writeFileSync(join(server.contentDir, 'withdrawn.md'), '# Withdrawn\n', 'utf-8');
    const opened = openDocument(server, 'withdrawn.md');
    await pollUntil(() => synced(opened), 10_000, 50, 'the session synced');
    const socketsAtLoss: number[] = [];
    cleanups.push(opened.session.holdOnLoss(() => socketsAtLoss.push(opened.socketsOpened())));

    opened.session.withdrawIdentity();
    await pollUntil(() => !synced(opened), 5_000, 50, 'the withdrawn session disconnected');
    expect(socketsAtLoss).toEqual([]);
    const socketsWhileWithdrawn = opened.socketsOpened();
    opened.session.restoreIdentity();

    await pollUntil(() => socketsAtLoss.length === 1, 5_000, 25, 'the restored session asked');
    expect(opened.socketsOpened()).toBe(socketsWhileWithdrawn);
    opened.session.releaseHold();
    await pollUntil(() => synced(opened), 10_000, 50, 'the released session reconnected');
  }, 30_000);
});
