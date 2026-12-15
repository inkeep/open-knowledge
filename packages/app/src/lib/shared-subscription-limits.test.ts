import { createRequire } from 'node:module';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { Hocuspocus } from '@hocuspocus/server';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

const CommonJSHocuspocus = createRequire(import.meta.url)('@hocuspocus/server')
  .Hocuspocus as typeof Hocuspocus;
const cleanups: Array<() => Promise<void>> = [];
const releases: Array<() => void> = [];

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  releases.push(resolve);
  return { promise, resolve };
}

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.each([
  ['ESM', Hocuspocus],
  ['CommonJS', CommonJSHocuspocus],
] as const)('%s subscription budgets', (_format, HocuspocusClass) => {
  async function fixture(
    limits = { maxPendingDocuments: 2, maxPendingSubscriptionJobs: 4, maxPendingDocumentLoads: 4 },
  ) {
    const hocuspocus = new HocuspocusClass({ quiet: true, ...limits });
    const listener = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    listener.on('connection', (socket) => {
      socket.binaryType = 'arraybuffer';
      const connection = hocuspocus.handleConnection(socket, new Request('http://localhost/'));
      socket.on('message', (data) => {
        if (!(data instanceof ArrayBuffer)) throw new Error('Expected binary frame');
        connection.handleMessage(new Uint8Array(data));
      });
      socket.on('close', (code, reason) =>
        connection.handleClose({ code, reason: reason.toString() }),
      );
    });
    await new Promise<void>((resolve) => listener.on('listening', resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await Promise.allSettled(hocuspocus.loadingDocuments.values());
      await Promise.all(
        [...hocuspocus.documents.values()].map((document) => hocuspocus.unloadDocument(document)),
      );
    });
    const server = { hocuspocus };
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing listener');
    async function client() {
      const socket = new HocuspocusProviderWebsocket({
        url: `ws://127.0.0.1:${address.port}`,
        WebSocketPolyfill: WebSocket,
        autoConnect: false,
      });
      const providers: HocuspocusProvider[] = [];
      cleanups.push(async () => {
        for (const provider of providers) {
          provider.destroy();
          provider.document.destroy();
        }
        socket.destroy();
      });
      const opening = new Promise<void>((resolve) => socket.on('open', () => resolve()));
      void socket.connect();
      await opening;
      function subscribe(name: string) {
        const failures: string[] = [];
        const provider = new HocuspocusProvider({
          name,
          websocketProvider: socket,
          sessionAwareness: true,
          onAuthenticationFailed: ({ reason }) => failures.push(reason),
        });
        providers.push(provider);
        provider.attach();
        return { provider, failures };
      }
      return { socket, subscribe };
    }
    return { server, client };
  }

  test.each(['onAuthenticate', 'onLoadDocument'] as const)(
    '%s work stays charged to its connection after detach without blocking another client',
    async (hook) => {
      const { server, client } = await fixture();
      const held = gate();
      let entered = 0;
      server.hocuspocus.configuration.extensions.unshift({
        [hook]: async ({ documentName }: { documentName: string }) => {
          if (!documentName.startsWith('held-')) return;
          entered += 1;
          await held.promise;
        },
      });
      const first = await client();
      const healthy = first.subscribe('healthy');
      await expect.poll(() => healthy.provider.isSynced).toBe(true);
      const a = first.subscribe('held-a');
      const b = first.subscribe('held-b');
      await expect.poll(() => entered).toBe(2);
      a.provider.detach();
      b.provider.detach();
      const overflow = first.subscribe('overflow');
      await expect.poll(() => overflow.failures).toContain('temporarily-unavailable');
      const second = await client();
      const peer = second.subscribe('healthy');
      await expect.poll(() => peer.provider.isSynced).toBe(true);
      healthy.provider.document.getText('source').insert(0, 'healthy peer remains live');
      await expect
        .poll(() => peer.provider.document.getText('source').toString())
        .toBe('healthy peer remains live');
      expect(entered).toBe(2);
      held.resolve();
      await expect.poll(() => server.hocuspocus.loadingDocuments.size).toBe(0);
      overflow.provider.detach();
      overflow.provider.sessionId = crypto.randomUUID();
      overflow.provider.attach();
      await expect.poll(() => overflow.provider.isSynced).toBe(true);
    },
  );

  test('global jobs survive disconnect and are released only when work settles', async () => {
    const { server, client } = await fixture();
    const held = gate();
    let entered = 0;
    let finished = 0;
    server.hocuspocus.configuration.extensions.unshift({
      async onAuthenticate({ documentName }) {
        if (!documentName.startsWith('held-')) return;
        entered += 1;
        await held.promise;
        finished += 1;
      },
    });
    for (let index = 0; index < 2; index += 1) {
      const connection = await client();
      connection.subscribe(`held-${index}-a`);
      connection.subscribe(`held-${index}-b`);
      await expect.poll(() => entered).toBe((index + 1) * 2);
      connection.socket.disconnect();
      await expect.poll(() => connection.socket.webSocket).toBeNull();
    }
    const replacement = await client();
    const rejected = replacement.subscribe('replacement');
    await expect.poll(() => rejected.failures).toContain('temporarily-unavailable');
    expect(entered).toBe(4);
    held.resolve();
    await expect.poll(() => finished).toBe(4);
    rejected.provider.detach();
    rejected.provider.sessionId = crypto.randomUUID();
    rejected.provider.attach();
    await expect.poll(() => rejected.provider.isSynced).toBe(true);
  });

  test('a socket closed during a held load leaves no waiter for a reconnect to join', async () => {
    const { server, client } = await fixture({
      maxPendingDocuments: 2,
      maxPendingSubscriptionJobs: 2,
      maxPendingDocumentLoads: 4,
    });
    const held = gate();
    let loads = 0;
    server.hocuspocus.configuration.extensions.unshift({
      async onLoadDocument({ documentName }) {
        if (documentName !== 'held') return;
        loads += 1;
        await held.promise;
      },
    });
    const dropped = await client();
    dropped.subscribe('held');
    await expect.poll(() => loads).toBe(1);
    dropped.socket.disconnect();
    await expect.poll(() => dropped.socket.webSocket).toBeNull();
    const reconnected = await client();
    const retried = reconnected.subscribe('held');
    await expect.poll(() => retried.failures).toContain('temporarily-unavailable');
    const next = reconnected.subscribe('next');
    await expect.poll(() => next.provider.isSynced).toBe(true);
    expect(loads).toBe(1);
  });

  test('a resident document attaches while another load holds the whole load budget', async () => {
    const { server, client } = await fixture({
      maxPendingDocuments: 4,
      maxPendingSubscriptionJobs: 8,
      maxPendingDocumentLoads: 1,
    });
    const held = gate();
    server.hocuspocus.configuration.extensions.unshift({
      async onLoadDocument({ documentName }) {
        if (documentName === 'held') await held.promise;
      },
    });
    const first = await client();
    const resident = first.subscribe('resident');
    await expect.poll(() => resident.provider.isSynced).toBe(true);
    first.subscribe('held');
    await expect.poll(() => server.hocuspocus.loadingDocuments.has('held')).toBe(true);
    const second = await client();
    const peer = second.subscribe('resident');
    await expect.poll(() => peer.provider.isSynced).toBe(true);
    expect(peer.failures).toEqual([]);
  });

  test('authentication rechecks global capacity for previously queued document addresses', async () => {
    const { server, client } = await fixture({
      maxPendingDocuments: 2,
      maxPendingSubscriptionJobs: 1,
      maxPendingDocumentLoads: 2,
    });
    const held = gate();
    const entered: string[] = [];
    server.hocuspocus.configuration.extensions.unshift({
      async onAuthenticate({ documentName }) {
        entered.push(documentName);
        await held.promise;
      },
    });
    const queued = await client();
    const address = `queued\0${crypto.randomUUID()}`;
    const message = (auth: boolean) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarString(encoder, address);
      encoding.writeVarUint(encoder, auth ? 2 : 0);
      encoding.writeVarUint(encoder, 0);
      if (auth) encoding.writeVarString(encoder, '');
      else encoding.writeVarUint8Array(encoder, new Uint8Array([0]));
      queued.socket.send(encoding.toUint8Array(encoder));
    };
    message(false);
    const barrier = queued.subscribe('barrier');
    await expect.poll(() => entered).toEqual(['barrier']);
    const failed = new Promise<Uint8Array>((resolve) =>
      queued.socket.on('message', ({ data }) => resolve(new Uint8Array(data))),
    );
    message(true);
    await expect.poll(() => server.hocuspocus.getConnectionsCount()).toBe(0);
    const response = await Promise.race([
      failed,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Missing rejection')), 1000);
        void failed.finally(() => clearTimeout(timer));
      }),
    ]);
    const decoder = decoding.createDecoder(response);
    expect(decoding.readVarString(decoder)).toBe(address);
    expect(decoding.readVarUint(decoder)).toBe(2);
    expect(decoding.readVarUint(decoder)).toBe(1);
    expect(decoding.readVarString(decoder)).toBe('temporarily-unavailable');
    expect(entered).toEqual(['barrier']);
    expect(barrier.provider.isSynced).toBe(false);
  });

  test('a failed authentication hook releases both budgets for the next subscription', async () => {
    const { server, client } = await fixture({
      maxPendingDocuments: 1,
      maxPendingSubscriptionJobs: 1,
      maxPendingDocumentLoads: 1,
    });
    const held = gate();
    let entered = false;
    server.hocuspocus.configuration.extensions.unshift({
      async onAuthenticate({ documentName }) {
        if (documentName !== 'denied') return;
        entered = true;
        await held.promise;
        throw { reason: 'permission-denied' };
      },
    });
    const connection = await client();
    const denied = connection.subscribe('denied');
    await expect.poll(() => entered).toBe(true);
    held.resolve();
    await expect.poll(() => denied.failures).toContain('permission-denied');
    const next = connection.subscribe('next');
    await expect.poll(() => next.provider.isSynced).toBe(true);
  });

  test('the global load budget counts shared loads once and releases capacity after settlement', async () => {
    const { server, client } = await fixture({
      maxPendingDocuments: 4,
      maxPendingSubscriptionJobs: 8,
      maxPendingDocumentLoads: 1,
    });
    const held = gate();
    let loads = 0;
    server.hocuspocus.configuration.extensions.unshift({
      async onLoadDocument({ documentName }) {
        loads += 1;
        if (documentName === 'shared') await held.promise;
      },
    });
    const first = await client();
    const second = await client();
    const a = first.subscribe('shared');
    await expect.poll(() => loads).toBe(1);
    const b = second.subscribe('shared');
    const overflow = second.subscribe('another');
    await expect.poll(() => overflow.failures).toContain('temporarily-unavailable');
    expect(loads).toBe(1);
    held.resolve();
    await expect.poll(() => a.provider.isSynced && b.provider.isSynced).toBe(true);
    expect(loads).toBe(1);
    overflow.provider.detach();
    overflow.provider.sessionId = crypto.randomUUID();
    overflow.provider.attach();
    await expect.poll(() => overflow.provider.isSynced).toBe(true);
    expect(loads).toBe(2);
  });
});
