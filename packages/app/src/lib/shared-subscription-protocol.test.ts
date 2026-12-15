import { rmSync } from 'node:fs';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as decoding from 'lib0/decoding';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import {
  createPageRequest,
  createTestServer,
  deletePageRequest,
  type TestServer,
} from '../../tests/integration/test-harness';
import { createWorkerSandbox } from '../../tests/stress/_helpers/worker-sandbox';
import {
  __reapTimedOutEntries,
  __resetSyncPromiseCache,
  getSyncTimeoutMs,
  syncPromise,
} from '../editor/sync-promise';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';

const BROWSER_TOKEN = JSON.stringify({ clientConnectionType: 'browser' });

const servers: TestServer[] = [];
const sockets: HocuspocusProviderWebsocket[] = [];
const providers: HocuspocusProvider[] = [];
const sessions: CollaborationSession[] = [];
const sandboxRoots: string[] = [];

async function createSingleFileServer(): Promise<TestServer> {
  const { root, contentDir } = createWorkerSandbox('ok-shared-subscription-');
  sandboxRoots.push(root);
  return createTestServer({ ephemeral: true, contentDir });
}

test('identity withdrawal stops an established session immediately and retains its pending edits', async () => {
  const server = await createSingleFileServer();
  servers.push(server);
  const session = new CollaborationSession(`${server.wsUrl}/collab`, new CollaborationLifecycle(), {
    websocket: {
      WebSocketPolyfill: WebSocket,
    },
  });
  sessions.push(session);
  const name = `withdraw-${crypto.randomUUID()}.md`;
  const provider = session.createProvider({ token: BROWSER_TOKEN, name });
  providers.push(provider);
  await expect.poll(() => provider.isSynced).toBe(true);
  provider.document.getText('source').insert(0, 'acknowledged');
  await expect
    .poll(() => server.hocuspocus.documents.get(name)?.getText('source').toString())
    .toBe('acknowledged');
  const serverDocument = server.hocuspocus.documents.get(name);
  session.withdrawIdentity();
  provider.document.getText('source').insert(12, ' private pending edit');
  session.attach(provider);
  session.resumeSubscription(provider);
  provider.forceSync();
  expect(provider.isAttached).toBe(false);
  expect(session.websocket.shouldConnect).toBe(false);
  await expect.poll(() => session.websocket.webSocket?.readyState ?? 3).toBe(3);
  expect(serverDocument?.getText('source').toString()).toBe('acknowledged');
  expect(provider.document.getText('source').toString()).toBe('acknowledged private pending edit');
});

async function fixture({ ephemeral = true }: { ephemeral?: boolean } = {}) {
  const server = ephemeral ? await createSingleFileServer() : await createTestServer();
  servers.push(server);
  const socket = new HocuspocusProviderWebsocket({
    url: `${server.wsUrl}/collab`,
    WebSocketPolyfill: WebSocket,
    autoConnect: false,
    initialDelay: 0,
    delay: 10,
    minDelay: 10,
    jitter: false,
  });
  sockets.push(socket);
  let upgrades = 0;
  socket.on('open', () => {
    upgrades += 1;
  });
  const provider = (name: string, token?: () => Promise<string>) => {
    const instance = new HocuspocusProvider({
      websocketProvider: socket,
      name,
      document: new Y.Doc(),
      sessionAwareness: true,
      token: token ?? BROWSER_TOKEN,
    });
    providers.push(instance);
    instance.attach();
    return instance;
  };
  void socket.connect().catch(() => {});
  await expect.poll(() => upgrades).toBe(1);
  return { server, socket, provider, upgrades: () => upgrades };
}

afterEach(async () => {
  __resetSyncPromiseCache();
  for (const provider of providers.splice(0)) provider.destroy();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const session of sessions.splice(0)) session.dispose();
  await Promise.all(servers.splice(0).map((server) => server.cleanup()));
  for (const root of sandboxRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test.each(['earlier', 'later'] as const)(
  'same document subscriptions survive releasing the %s subscriber',
  async (released) => {
    const rig = await fixture();
    const name = `shared-${crypto.randomUUID()}.md`;
    const first = rig.provider(name);
    const second = rig.provider(name);
    await expect.poll(() => first.isSynced && second.isSynced).toBe(true);
    expect(first.effectiveName).not.toBe(second.effectiveName);
    first.document.getText('source').insert(0, 'shared content');
    await expect.poll(() => second.document.getText('source').toString()).toBe('shared content');
    const [gone, survivor] = released === 'earlier' ? [first, second] : [second, first];
    gone.detach();
    expect(gone.isSynced).toBe(false);
    survivor.document.getText('source').insert(14, ' remains live');
    await expect
      .poll(() => rig.server.hocuspocus.documents.get(name)?.getText('source').toString())
      .toBe('shared content remains live');
    rig.server.hocuspocus.documents.get(name)?.getText('source').insert(0, 'server: ');
    await expect
      .poll(() => survivor.document.getText('source').toString())
      .toBe('server: shared content remains live');
    expect(rig.upgrades()).toBe(1);
    expect(survivor.isSynced).toBe(true);
  },
);

test('cancelled authentication cannot attach late or interrupt a healthy peer', async () => {
  const rig = await fixture();
  const name = `held-auth-${crypto.randomUUID()}.md`;
  const gate = Promise.withResolvers<void>();
  let entered = false;
  let settled = false;
  rig.server.hocuspocus.configuration.extensions.unshift({
    async onAuthenticate({ documentName }) {
      if (documentName !== name) return;
      entered = true;
      await gate.promise;
      settled = true;
    },
  });
  const peer = rig.provider(`healthy-${crypto.randomUUID()}.md`);
  await expect.poll(() => peer.isSynced).toBe(true);
  const held = rig.provider(name);
  await expect.poll(() => entered).toBe(true);
  held.detach();
  gate.resolve();
  await expect.poll(() => settled).toBe(true);
  peer.document.getText('source').insert(0, 'peer after cancellation');
  await expect
    .poll(() =>
      rig.server.hocuspocus.documents.get(peer.configuration.name)?.getText('source').toString(),
    )
    .toBe('peer after cancellation');
  expect(held.isAuthenticated).toBe(false);
  expect(held.isAttached).toBe(false);
  expect(rig.server.hocuspocus.documents.has(name)).toBe(false);
  expect(rig.upgrades()).toBe(1);
});

test('one cancelled waiter leaves a same-document load live for its peer', async () => {
  const rig = await fixture();
  const name = `shared-load-${crypto.randomUUID()}.md`;
  const gate = Promise.withResolvers<void>();
  let loads = 0;
  rig.server.hocuspocus.configuration.extensions.unshift({
    async onLoadDocument({ documentName }) {
      if (documentName !== name) return;
      loads += 1;
      await gate.promise;
    },
  });
  const embed = rig.provider(name);
  const editor = rig.provider(name);
  await expect.poll(() => loads).toBe(1);
  embed.detach();
  gate.resolve();
  await expect.poll(() => editor.isSynced).toBe(true);
  editor.document.getText('source').insert(0, 'editor survives embed cancellation');
  await expect
    .poll(() => rig.server.hocuspocus.documents.get(name)?.getText('source').toString())
    .toBe('editor survives embed cancellation');
  expect(embed.isSynced).toBe(false);
  expect(loads).toBe(1);
  expect(rig.upgrades()).toBe(1);
});

test('repeated explicit retries cannot amplify a retired unresolved load', async () => {
  const rig = await fixture();
  const name = `retired-load-${crypto.randomUUID()}.md`;
  const gate = Promise.withResolvers<void>();
  let loads = 0;
  let completed = false;
  rig.server.hocuspocus.configuration.extensions.unshift({
    async onLoadDocument({ documentName }) {
      if (documentName !== name) return;
      loads += 1;
      await gate.promise;
      completed = true;
    },
  });
  const peer = rig.provider(`load-peer-${crypto.randomUUID()}.md`);
  await expect.poll(() => peer.isSynced).toBe(true);
  const stalled = rig.provider(name);
  await expect.poll(() => loads).toBe(1);
  stalled.detach();
  for (let retry = 0; retry < 12; retry += 1) {
    const attempt = rig.provider(name);
    let reason = '';
    attempt.on('authenticationFailed', (event) => {
      reason = event.reason;
    });
    await expect.poll(() => reason).toBe('temporarily-unavailable');
    attempt.detach();
  }
  peer.document.getText('source').insert(0, 'healthy through retry saturation');
  await expect
    .poll(() =>
      rig.server.hocuspocus.documents.get(peer.configuration.name)?.getText('source').toString(),
    )
    .toBe('healthy through retry saturation');
  expect(loads).toBe(1);
  expect(rig.server.hocuspocus.loadingDocuments.size).toBe(1);
  expect(rig.upgrades()).toBe(1);
  gate.resolve();
  await expect.poll(() => completed).toBe(true);
  await expect.poll(() => rig.server.hocuspocus.documents.has(name)).toBe(false);
  await expect.poll(() => rig.server.hocuspocus.loadingDocuments.size).toBe(0);
  const retry = rig.provider(name);
  await expect.poll(() => retry.isSynced).toBe(true);
  expect(loads).toBe(2);
});

test('a late token cannot authenticate a replacement attachment', async () => {
  const rig = await fixture();
  const gate = Promise.withResolvers<void>();
  let tokens = 0;
  let lateTokenReturned = false;
  const provider = rig.provider(`token-${crypto.randomUUID()}.md`, async () => {
    tokens += 1;
    if (tokens === 1) {
      await gate.promise;
      lateTokenReturned = true;
    }
    return BROWSER_TOKEN;
  });
  const retiredKey = provider.effectiveName;
  provider.detach();
  provider.sessionId = crypto.randomUUID();
  provider.attach();
  await expect.poll(() => provider.isSynced).toBe(true);
  const socket = rig.socket.webSocket;
  if (!socket) throw new Error('expected an open shared socket');
  const sentTypes: number[] = [];
  const send = socket.send.bind(socket);
  socket.send = (data: Uint8Array) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    decoding.readVarString(decoder);
    sentTypes.push(decoding.readVarUint(decoder));
    send(data);
  };
  gate.resolve();
  await expect.poll(() => lateTokenReturned).toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  expect(sentTypes).not.toContain(2);
  expect(provider.effectiveName).not.toBe(retiredKey);
  expect(provider.isAuthenticated).toBe(true);
  expect(rig.socket.configuration.providerMap.size).toBe(1);
  expect(rig.upgrades()).toBe(1);
});

test('a session suspends after offline page edits have synchronized', async () => {
  const server = await createTestServer();
  servers.push(server);
  const lifecycle = new CollaborationLifecycle();
  lifecycle.setEnabled(true);
  const session = new CollaborationSession(`${server.wsUrl}/collab`, lifecycle, {
    websocket: {
      WebSocketPolyfill: WebSocket,
      initialDelay: 0,
      delay: 10,
      minDelay: 10,
      jitter: false,
    },
  });
  sessions.push(session);
  const name = `offline-${crypto.randomUUID()}.md`;
  const page = session.createProvider({ token: BROWSER_TOKEN, name });
  providers.push(page);
  await expect.poll(() => page.isSynced).toBe(true);

  session.websocket.disconnect();
  await expect.poll(() => session.websocket.webSocket).toBe(null);
  page.document.getText('source').insert(0, 'An offline edit.\n');
  await session.websocket.connect();
  await expect.poll(() => page.isSynced).toBe(true);
  await expect
    .poll(() => server.hocuspocus.documents.get(name)?.getText('source').toString())
    .toBe('An offline edit.\n');

  lifecycle.suspendNow();
  await expect.poll(() => lifecycle.isSuspended).toBe(true);
  expect(page.isAttached).toBe(false);
  expect(session.websocket.shouldConnect).toBe(false);
});

test('one physical 1008 close independently resynchronizes every eligible subscription', async () => {
  const server = await createSingleFileServer();
  servers.push(server);
  const session = new CollaborationSession(`${server.wsUrl}/collab`, new CollaborationLifecycle(), {
    websocket: {
      WebSocketPolyfill: WebSocket,
      initialDelay: 0,
      delay: 10,
      minDelay: 10,
      jitter: false,
    },
  });
  sessions.push(session);
  let opens = 0;
  session.websocket.on('open', () => {
    opens += 1;
  });
  const name = `recovery-${crypto.randomUUID()}.md`;
  const editor = session.createProvider({ token: BROWSER_TOKEN, name });
  const embed = session.createProvider({ token: BROWSER_TOKEN, name });
  const system = session.createProvider({
    token: BROWSER_TOKEN,
    name: `system-${crypto.randomUUID()}.md`,
  });
  providers.push(editor, embed, system);
  await expect.poll(() => editor.isSynced && embed.isSynced && system.isSynced).toBe(true);
  editor.document.getText('source').insert(0, 'before loss');
  await expect.poll(() => embed.document.getText('source').toString()).toBe('before loss');
  const closed = new Promise<void>((resolve) =>
    session.websocket.on('close', () => {
      editor.document.getText('source').insert(11, ' pending');
      system.document.getText('source').insert(0, 'system pending');
      expect(editor.isSynced).toBe(false);
      expect(embed.isSynced).toBe(false);
      resolve();
    }),
  );
  session.websocket.webSocket?.close(1008, 'recoverable transport test');
  await closed;
  await expect.poll(() => opens).toBe(2);
  await expect.poll(() => editor.isSynced && embed.isSynced && system.isSynced).toBe(true);
  await expect.poll(() => embed.document.getText('source').toString()).toBe('before loss pending');
  await expect
    .poll(() =>
      server.hocuspocus.documents.get(system.configuration.name)?.getText('source').toString(),
    )
    .toBe('system pending');
  expect(session.websocket.configuration.providerMap.size).toBe(3);
});

test('a partially initialized failed load remains quarantined until observer cleanup finishes', async () => {
  const rig = await fixture();
  const name = `partial-load-${crypto.randomUUID()}.md`;
  const cleanup = Promise.withResolvers<void>();
  let loads = 0;
  let cleaning = false;
  let destroyed = false;
  rig.server.hocuspocus.configuration.extensions.unshift({
    onLoadDocument({ documentName, document }) {
      if (documentName !== name) return;
      loads += 1;
      if (loads !== 1) return;
      document.on('destroy', () => {
        destroyed = true;
      });
      throw new Error('partial initialization test');
    },
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== name || loads !== 1) return;
      cleaning = true;
      await cleanup.promise;
    },
  });
  const failed = rig.provider(name);
  await expect.poll(() => cleaning).toBe(true);
  failed.detach();
  const retry = rig.provider(name);
  let reason = '';
  retry.on('authenticationFailed', (event) => {
    reason = event.reason;
  });
  await expect.poll(() => reason).toBe('temporarily-unavailable');
  expect(loads).toBe(1);
  expect(destroyed).toBe(false);
  retry.detach();
  cleanup.resolve();
  await expect.poll(() => destroyed).toBe(true);
  await expect.poll(() => rig.server.hocuspocus.loadingDocuments.size).toBe(0);
  const fresh = rig.provider(name);
  await expect.poll(() => fresh.isSynced).toBe(true);
  expect(loads).toBe(2);
  expect(rig.upgrades()).toBe(1);
});

test('the readiness deadline cancels only its held attachment and Retry uses a fresh key', async () => {
  const server = await createSingleFileServer();
  servers.push(server);
  const session = new CollaborationSession(`${server.wsUrl}/collab`, new CollaborationLifecycle(), {
    websocket: {
      WebSocketPolyfill: WebSocket,
    },
  });
  sessions.push(session);
  const name = `timeout-${crypto.randomUUID()}.md`;
  const gate = Promise.withResolvers<void>();
  let entered = false;
  let settled = false;
  server.hocuspocus.configuration.extensions.unshift({
    async onAuthenticate({ documentName }) {
      if (documentName === name) {
        entered = true;
        await gate.promise;
        settled = true;
      }
    },
  });
  const peer = session.createProvider({
    token: BROWSER_TOKEN,
    name: `timeout-peer-${crypto.randomUUID()}.md`,
  });
  const held = session.createProvider({ token: BROWSER_TOKEN, name });
  providers.push(peer, held);
  const ready = syncPromise(name, held);
  const failure = ready.catch((error: Error) => error);
  await expect.poll(() => entered && peer.isSynced).toBe(true);
  const retiredKey = held.effectiveName;
  expect(__reapTimedOutEntries(Date.now() + getSyncTimeoutMs() + 1)).toBe(1);
  expect((await failure)?.name).toBe('SyncTimeoutError');
  expect(held.isAttached).toBe(false);
  expect(peer.isSynced).toBe(true);
  gate.resolve();
  await expect.poll(() => settled).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  session.attach(held);
  await expect.poll(() => held.isSynced).toBe(true);
  expect(held.effectiveName).not.toBe(retiredKey);
  expect(session.websocket.configuration.providerMap.size).toBe(2);
});

test('a later same-name subscriber joins an already established peer', async () => {
  const rig = await fixture();
  const name = `late-peer-${crypto.randomUUID()}.md`;
  const first = rig.provider(name);
  await expect.poll(() => first.isSynced).toBe(true);
  first.document.getText('source').insert(0, 'existing peer exact content');
  const later = rig.provider(name);
  await expect.poll(() => later.isSynced).toBe(true);
  expect(later.document.getText('source').toString()).toBe('existing peer exact content');
  expect(rig.upgrades()).toBe(1);
});

test('failed partial observer cleanup preserves quarantine and reports the error', async () => {
  const rig = await fixture();
  const name = `cleanup-failure-${crypto.randomUUID()}.md`;
  let loads = 0;
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
  rig.server.hocuspocus.configuration.extensions.unshift({
    onLoadDocument({ documentName }) {
      if (documentName === name) {
        loads += 1;
        throw new Error('partial load');
      }
    },
    beforeUnloadDocument({ documentName }) {
      if (documentName === name) throw new Error('observer cleanup failed');
    },
  });
  try {
    const failed = rig.provider(name);
    await expect.poll(() => reported.mock.calls.length).toBeGreaterThan(0);
    failed.detach();
    const retry = rig.provider(name);
    let reason = '';
    retry.on('authenticationFailed', (event) => {
      reason = event.reason;
    });
    await expect.poll(() => reason).toBe('temporarily-unavailable');
    expect(loads).toBe(1);
    expect(rig.upgrades()).toBe(1);
    expect(
      reported.mock.calls.filter(
        ([message]) => message === 'Hocuspocus: failed document cleanup quarantined',
      ),
    ).toEqual([
      [
        'Hocuspocus: failed document cleanup quarantined',
        {
          documentName: name,
          loadError: expect.objectContaining({ message: 'partial load' }),
          cleanupError: expect.objectContaining({ message: 'observer cleanup failed' }),
        },
      ],
    ]);
  } finally {
    reported.mockRestore();
  }
});

test('permission denial and document deletion leave the healthy shared peer live', async () => {
  const rig = await fixture({ ephemeral: false });
  const healthy = rig.provider(`healthy-permission-${crypto.randomUUID()}.md`);
  await expect.poll(() => healthy.isSynced).toBe(true);
  healthy.document.getText('source').insert(0, 'healthy exact content');
  const deniedPath = `denied-${crypto.randomUUID()}.md`;
  rig.server.hocuspocus.configuration.extensions.unshift({
    async onAuthenticate({ documentName }) {
      if (documentName === deniedPath) throw new Error('permission denied');
    },
  });
  const denied = rig.provider(deniedPath);
  let reason = '';
  denied.on('authenticationFailed', (event) => {
    reason = event.reason;
  });
  await expect.poll(() => reason).toBe('permission-denied');
  expect(denied.isSynced).toBe(false);
  expect(rig.server.hocuspocus.documents.has(deniedPath)).toBe(false);
  const deletedPath = `deleted-${crypto.randomUUID()}.md`;
  const created = await createPageRequest(rig.server, { path: deletedPath });
  expect(created.status, await created.clone().text()).toBe(201);
  const deleted = rig.provider(deletedPath);
  await expect.poll(() => deleted.isSynced).toBe(true);
  let closed = false;
  deleted.on('close', () => {
    closed = true;
  });
  const removed = await deletePageRequest(rig.server, deletedPath);
  expect(removed.status).toBe(200);
  expect((await removed.json()).document.path).toBe(deletedPath);
  await expect.poll(() => closed).toBe(true);
  healthy.document.getText('source').insert(21, ' survives');
  await expect
    .poll(() =>
      rig.server.hocuspocus.documents.get(healthy.configuration.name)?.getText('source').toString(),
    )
    .toBe('healthy exact content survives');
  expect(healthy.isSynced).toBe(true);
  expect(rig.upgrades()).toBe(1);
});

test('a session retries a retired load without interrupting its healthy peer', async () => {
  const server = await createSingleFileServer();
  servers.push(server);
  const session = new CollaborationSession(`${server.wsUrl}/collab`, new CollaborationLifecycle(), {
    websocket: {
      WebSocketPolyfill: WebSocket,
    },
  });
  sessions.push(session);
  const name = `automatic-retry-${crypto.randomUUID()}.md`;
  const gate = Promise.withResolvers<void>();
  let loads = 0;
  let rejections = 0;
  let upgrades = 0;
  session.websocket.on('open', () => {
    upgrades += 1;
  });
  server.hocuspocus.configuration.extensions.unshift({
    async onLoadDocument({ documentName }) {
      if (documentName !== name) return;
      loads += 1;
      await gate.promise;
    },
  });
  const held = session.createProvider({ token: BROWSER_TOKEN, name });
  const peer = session.createProvider({
    token: BROWSER_TOKEN,
    name: `retry-peer-${crypto.randomUUID()}.md`,
  });
  providers.push(held, peer);
  held.on('authenticationFailed', ({ reason }) => {
    if (reason === 'temporarily-unavailable') rejections += 1;
  });
  try {
    await expect.poll(() => loads === 1 && peer.isSynced).toBe(true);
    const retiredKey = held.effectiveName;
    session.detach(held);
    session.attach(held);
    const ready = syncPromise(name, held).then(
      () => null,
      (error: unknown) => error,
    );
    await expect.poll(() => rejections).toBeGreaterThanOrEqual(2);
    expect(loads).toBe(1);
    expect(held.isSynced).toBe(false);
    held.document.getText('source').insert(0, 'edit retained through retry');
    peer.document.getText('source').insert(0, 'peer remains live');
    await expect
      .poll(() =>
        server.hocuspocus.documents.get(peer.configuration.name)?.getText('source').toString(),
      )
      .toBe('peer remains live');
    gate.resolve();
    await expect.poll(() => held.isSynced).toBe(true);
    expect(await ready).toBeNull();
    await expect
      .poll(() => server.hocuspocus.documents.get(name)?.getText('source').toString())
      .toBe('edit retained through retry');
    expect(held.effectiveName).not.toBe(retiredKey);
    expect(loads).toBe(2);
    expect(upgrades).toBe(1);
  } finally {
    gate.resolve();
  }
});
