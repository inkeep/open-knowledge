import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import './idb-preload';
import { randomUUID } from 'node:crypto';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainOpenAnswer, BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  followLocalBrainServer,
  type LocalBrainServerFollow,
} from '../../src/cloud-web/desktop-window/follow-local-brain-server';
import { UNKNOWN_BRANCH_SENTINEL } from '../../src/editor/client-persistence';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { readReplayOutboxEntry } from '../../src/editor/replay-outbox';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { ControllableWebSocket } from './network-control';
import {
  createRestartableServer,
  fetchPrincipalId,
  pollUntil,
  type RestartableServer,
  readTestDoc,
  seedPoolServerInstanceId,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 30_000);

const SEED_MD = '# Followed Doc\n\nBase paragraph.\n';

const origin = (server: RestartableServer) => `http://127.0.0.1:${server.port}`;

interface Window {
  readonly session: CollaborationSession;
  readonly pool: ProviderPool;
  readonly sockets: readonly ControllableWebSocket[];
}

async function windowOn(
  server: RestartableServer,
  documentPath: string,
  principalId?: string,
): Promise<Window> {
  const url = `ws://127.0.0.1:${server.port}/collab`;
  const sockets: ControllableWebSocket[] = [];
  class CountedSocket extends ControllableWebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols);
      sockets.push(this);
    }
  }
  const session = new CollaborationSession(url, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: CountedSocket },
  });
  const pool = new ProviderPool(3, url, { session });
  if (principalId !== undefined) pool.setTabIdentity({ principalId, tabSessionId: randomUUID() });
  cleanups.push(() => {
    pool.dispose();
    session.dispose();
  });
  await seedPoolServerInstanceId(server, pool);
  pool.open(documentPath);
  pool.setActive(documentPath);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50, 'synced');
  await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);
  return { session, pool, sockets };
}

const sourceOf = (window: Window) =>
  window.pool.getActive()?.provider.document.getText('source').toString() ?? '';

const principalFile = (server: RestartableServer) =>
  join(brainLockDir(server.contentDir), 'principal.json');

function typeUnsentParagraph(window: Window, marker: string): void {
  const socket = window.sockets.at(-1);
  if (socket === undefined) throw new Error('the window has no socket');
  socket.setDropOutbound(true);
  const provider = window.pool.getActive()?.provider;
  if (provider === undefined) throw new Error('the window shows no document');
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  text.applyDelta([{ insert: marker }]);
  paragraph.insert(0, [text]);
  provider.document.getXmlFragment('default').push([paragraph]);
  expect(provider.unsyncedChanges).toBeGreaterThan(0);
}

interface Recorded {
  readonly follow: LocalBrainServerFollow;
  readonly opens: number[];
  readonly heldRequests: number[];
  readonly readsAgain: number[];
  movedTo: string | null;
  failedWith: BrainOpenFailure | null;
  outboxAtSwitch: boolean | null;
}

function recordFollow(
  server: string,
  documentPath: string,
  answers: () => Promise<BrainOpenAnswer>,
): Recorded {
  const recorded: Recorded = {
    opens: [],
    heldRequests: [],
    readsAgain: [],
    movedTo: null,
    failedWith: null,
    outboxAtSwitch: null,
    follow: {
      server,
      reopen: () => {
        recorded.opens.push(Date.now());
        return answers();
      },
      holdRequests: () => {
        recorded.heldRequests.push(Date.now());
        return () => {};
      },
      readAgain: () => recorded.readsAgain.push(Date.now()),
      moveTo: (next) => {
        recorded.movedTo = next;
        void outboxHolds(documentPath).then((held) => {
          recorded.outboxAtSwitch = held;
        });
      },
      fail: (failure) => {
        recorded.failedWith = failure;
        void outboxHolds(documentPath).then((held) => {
          recorded.outboxAtSwitch = held;
        });
      },
    },
  };
  return recorded;
}

async function outboxHolds(documentPath: string): Promise<boolean> {
  return (
    (await readReplayOutboxEntry({
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath,
      storageScope: localBrainScope(),
    })) !== null
  );
}

async function expectMarkerOnce(
  server: RestartableServer,
  pool: ProviderPool,
  documentPath: string,
  marker: string,
) {
  const live = () => pool.getActive()?.provider.document.getText('source').toString() ?? '';
  const count = (text: string) => text.split(marker).length - 1;
  await pollUntil(() => count(live()) === 1, 10_000, 25, `${marker} in the document`);
  await pollUntil(
    () => count(readTestDoc(server.contentDir, documentPath)) === 1,
    10_000,
    25,
    `${marker} on disk`,
  );
  expect([count(live()), count(readTestDoc(server.contentDir, documentPath))]).toEqual([1, 1]);
}

describe('a window following its local brain server', () => {
  test('a server that comes back at another address: one open, the typing kept before the move, then once in the document there', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'followed-move.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const before = await windowOn(server, documentPath);
    const restarted = Promise.withResolvers<RestartableServer>();
    const recorded = recordFollow(origin(server), documentPath, async () => ({
      kind: 'ready',
      origin: origin(await restarted.promise),
    }));
    cleanups.push(followLocalBrainServer(before.session, before.pool, recorded.follow));

    typeUnsentParagraph(before, 'FOLLOWED-TO-ANOTHER-ADDRESS-91c2');
    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    restarted.resolve(server);
    await pollUntil(() => recorded.movedTo !== null, 15_000, 25, 'the window moved');

    expect(recorded.opens).toHaveLength(1);
    expect(recorded.heldRequests).toHaveLength(1);
    expect(recorded.movedTo).toBe(origin(server));
    await pollUntil(() => recorded.outboxAtSwitch !== null, 5_000, 25);
    expect(recorded.outboxAtSwitch).toBe(true);
    const after = await windowOn(server, documentPath);
    await expectMarkerOnce(server, after.pool, documentPath, 'FOLLOWED-TO-ANOTHER-ADDRESS-91c2');
  }, 70_000);

  test('an open that fails keeps the typing, and the next server of the brain gets it once', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'followed-failure.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const before = await windowOn(server, documentPath);
    const recorded = recordFollow(origin(server), documentPath, async () => ({
      kind: 'failed',
      failure: { kind: 'could-not-start', message: 'The server stopped several times in a row.' },
    }));
    cleanups.push(followLocalBrainServer(before.session, before.pool, recorded.follow));

    typeUnsentParagraph(before, 'KEPT-THROUGH-A-FAILED-OPEN-5e07');
    server.killNetwork();
    await server.exited;
    await pollUntil(() => recorded.failedWith !== null, 15_000, 25, 'the open failed');
    await pollUntil(() => recorded.outboxAtSwitch !== null, 5_000, 25);
    expect(recorded.outboxAtSwitch).toBe(true);
    expect(recorded.movedTo).toBeNull();

    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    const after = await windowOn(server, documentPath);
    await expectMarkerOnce(server, after.pool, documentPath, 'KEPT-THROUGH-A-FAILED-OPEN-5e07');
  }, 70_000);

  test('a server named again at the same address resumes in place: no move, the reads read again, the typing once', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'followed-resume.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const window = await windowOn(server, documentPath);
    const sameAddress = origin(server);
    let restarted = Promise.withResolvers<RestartableServer>();
    const recorded = recordFollow(sameAddress, documentPath, async () => {
      await restarted.promise;
      return { kind: 'ready', origin: sameAddress };
    });
    const pauses: number[] = [];
    cleanups.push(
      followLocalBrainServer(window.session, window.pool, recorded.follow, {
        setTimeout: (run, ms) => {
          pauses.push(ms);
          return globalThis.setTimeout(run, ms);
        },
        clearTimeout: (handle) => globalThis.clearTimeout(handle),
      }),
    );

    typeUnsentParagraph(window, 'RESUMED-AT-THE-SAME-ADDRESS-2b48');
    server = await server.killAndRestartOnSamePort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    restarted.resolve(server);

    await expectMarkerOnce(server, window.pool, documentPath, 'RESUMED-AT-THE-SAME-ADDRESS-2b48');
    expect(recorded.opens).toHaveLength(1);
    expect(recorded.readsAgain).toHaveLength(1);
    expect(recorded.movedTo).toBeNull();
    expect(recorded.failedWith).toBeNull();

    restarted = Promise.withResolvers<RestartableServer>();
    server = await server.killAndRestartOnSamePort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    restarted.resolve(server);
    await pollUntil(() => recorded.readsAgain.length === 2, 15_000, 25, 'the second resume');
    expect(recorded.opens).toHaveLength(2);
    expect(pauses).toEqual([]);
  }, 90_000);

  test('a window that leaves while its open is in flight keeps its typing for the next server', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'followed-left.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const before = await windowOn(server, documentPath);
    const recorded = recordFollow(origin(server), documentPath, () => new Promise(() => {}));
    const stopFollowing = followLocalBrainServer(before.session, before.pool, recorded.follow);

    typeUnsentParagraph(before, 'KEPT-WHEN-THE-WINDOW-LEFT-c3a1');
    server.killNetwork();
    await server.exited;
    await pollUntil(() => recorded.opens.length === 1, 15_000, 25, 'the open was asked');
    stopFollowing();
    before.pool.dispose();
    before.session.dispose();
    await pollUntil(() => outboxHolds(documentPath), 5_000, 25, 'the typing reached the outbox');

    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    const after = await windowOn(server, documentPath);
    await expectMarkerOnce(server, after.pool, documentPath, 'KEPT-WHEN-THE-WINDOW-LEFT-c3a1');
  }, 70_000);

  test("a following window never opens a socket to another brain's server that took its old address, while a window that does not follow binds to it", async () => {
    let first = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => first.shutdown());
    const documentPath = 'swapped-doc.md';
    writeFileSync(join(first.contentDir, documentPath), SEED_MD, 'utf-8');
    const secondBefore = await createRestartableServer({ keepContentDir: true });
    writeFileSync(join(secondBefore.contentDir, documentPath), 'SECOND-BRAIN-PAGE\n', 'utf-8');
    await pollUntil(
      async () => (await fetchPrincipalId(secondBefore)).length > 0,
      5_000,
      50,
      'the second brain has its identity',
    );
    const secondContent = secondBefore.contentDir;
    await secondBefore.shutdown();
    copyFileSync(principalFile(first), join(brainLockDir(secondContent), 'principal.json'));
    const identity = await fetchPrincipalId(first);
    const following = await windowOn(first, documentPath, identity);
    const notFollowing = await windowOn(first, documentPath, identity);
    const moved = Promise.withResolvers<RestartableServer>();
    const recorded = recordFollow(origin(first), documentPath, async () => ({
      kind: 'ready',
      origin: origin(await moved.promise),
    }));
    cleanups.push(followLocalBrainServer(following.session, following.pool, recorded.follow));

    const oldPort = first.port;
    first.killNetwork();
    await first.exited;
    await pollUntil(() => recorded.opens.length === 1, 10_000, 25, 'the following window asked');
    const socketsAtLoss = following.sockets.length;
    typeUnsentParagraph(following, 'TYPED-WHILE-AWAY-7d3e');
    const second = await createRestartableServer({
      contentDir: secondContent,
      port: oldPort,
      keepContentDir: true,
    });
    cleanups.push(() => second.shutdown());
    expect(await fetchPrincipalId(second)).toBe(identity);
    await pollUntil(
      () => sourceOf(notFollowing).includes('SECOND-BRAIN-PAGE'),
      30_000,
      50,
      "the window that does not follow bound to the second brain's page",
    );

    expect(following.sockets).toHaveLength(socketsAtLoss);
    expect(sourceOf(following)).not.toContain('SECOND-BRAIN-PAGE');

    first = await first.killAndRestartOnAnotherPort({ downtimeMs: 0 });
    cleanups.push(() => first.shutdown());
    moved.resolve(first);
    await pollUntil(() => recorded.movedTo !== null, 15_000, 25, 'the following window moved');
    expect(recorded.movedTo).toBe(origin(first));
    const after = await windowOn(first, documentPath, identity);
    await expectMarkerOnce(first, after.pool, documentPath, 'TYPED-WHILE-AWAY-7d3e');
    expect(readTestDoc(secondContent, documentPath)).not.toContain('TYPED-WHILE-AWAY-7d3e');
  }, 120_000);
});
