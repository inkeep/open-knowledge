import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Compartment } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { MessageType, WebSocketStatus } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import {
  __peekCm,
  __resetCacheForTests,
  evictTiptapView,
  mountCmEditor,
  mountTiptapEditor,
  peekTiptap,
  setActivityMountList,
  subscribePoolEviction,
} from './editor-cache';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  __resetCacheForTests();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function createConnection() {
  const server = createServer();
  const websocketServer = new WebSocketServer({ noServer: true });
  const tcpSockets = new Set<Duplex>();
  const clients: WebSocket[] = [];
  const upgrades: { request: IncomingMessage; socket: Duplex; head: Buffer }[] = [];
  server.on('connection', (socket) => {
    tcpSockets.add(socket);
    socket.on('close', () => tcpSockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => upgrades.push({ request, socket, head }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');

  class ObservedSocket extends WebSocket {
    constructor(url: string) {
      super(url);
      clients.push(this);
      this.on('error', () => {});
    }
  }

  const lifecycle = new CollaborationLifecycle();
  lifecycle.setEnabled(true);
  const session = new CollaborationSession(`ws://127.0.0.1:${address.port}`, lifecycle, {
    websocket: {
      WebSocketPolyfill: ObservedSocket,
      delay: 10,
      minDelay: 10,
      maxDelay: 10,
      jitter: false,
    },
  });
  const provider = session.createProvider({ name: 'doc' });
  const peer = session.createProvider({ name: 'peer' });
  const unsubscribe = subscribePoolEviction({
    entries: new Map([['doc', { provider }]]),
    onEvict: () => () => {},
  });
  cleanups.push(async () => {
    unsubscribe();
    session.dispose();
    provider.destroy();
    peer.destroy();
    for (const socket of tcpSockets) socket.destroy();
    websocketServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const accept = async (index: number) => {
    await vi.waitFor(() => expect(upgrades.length).toBeGreaterThan(index), { interval: 5 });
    const { request, socket, head } = upgrades[index];
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocket.on('error', () => {});
      websocket.send(new Uint8Array([MessageType.Ping]));
    });
    await vi.waitFor(() => expect(clients[index].readyState).toBe(WebSocket.OPEN), {
      interval: 5,
    });
  };

  await vi.waitFor(() => expect(upgrades).toHaveLength(1), { interval: 5 });
  return { provider, peer, lifecycle, transport: session.websocket, clients, accept };
}

test('activation preserves a prewarmed handshake that is still pending', async () => {
  const { transport, clients, accept } = await createConnection();
  const pendingSocket = transport.webSocket;
  expect(transport.status).toBe(WebSocketStatus.Connecting);

  setActivityMountList(['doc']);

  expect(transport.webSocket === pendingSocket).toBe(true);
  expect(clients).toHaveLength(1);
  await accept(0);
  expect(transport.status).toBe(WebSocketStatus.Connected);
});

test('removing only the visual view preserves the source subscription and document', async () => {
  const { provider, accept } = await createConnection();
  await accept(0);
  const document = provider.document;
  const source = document.getText('source');
  const destroyEditor = vi.fn();
  const container = {} as HTMLElement;
  mountTiptapEditor({
    documentPath: 'doc',
    container,
    factory: () => ({
      editor: { destroy: destroyEditor, state: {} } as unknown as Editor,
      provider,
      ydoc: document,
      ytext: source,
    }),
  });
  const sourceEntry = mountCmEditor({
    documentPath: 'doc',
    container,
    factory: () => ({
      view: { destroy: vi.fn() } as unknown as EditorView,
      provider,
      ydoc: document,
      ytext: source,
      themeCompartment: new Compartment(),
      wordWrapCompartment: new Compartment(),
      placeholderCompartment: new Compartment(),
    }),
  });
  expect(evictTiptapView('doc', 'closed')).toBe(true);
  expect(destroyEditor).toHaveBeenCalledOnce();
  expect(peekTiptap('doc')).toBeUndefined();
  expect(__peekCm('doc')).toBe(sourceEntry);
  expect(provider.isAttached).toBe(true);
  expect(document.isDestroyed).toBe(false);
  const unsynced = provider.unsyncedChanges;
  source.insert(source.length, '# After deck toggle\n');
  expect(provider.unsyncedChanges).toBeGreaterThan(unsynced);
});

test('activation preserves an already open connection', async () => {
  const { transport, clients, accept } = await createConnection();
  await accept(0);
  const connectedSocket = transport.webSocket;

  setActivityMountList(['doc']);

  expect(transport.webSocket).toBe(connectedSocket);
  expect(clients).toHaveLength(1);
});

test('reactivation reattaches the document without closing its shared connection', async () => {
  const measure = vi.spyOn(performance, 'measure');
  const connects = () => measure.mock.calls.filter(([name]) => name === 'ok/collab/attach').length;
  const disconnects = () =>
    measure.mock.calls.filter(([name]) => name === 'ok/collab/detach').length;
  const { provider, peer, transport, clients, accept } = await createConnection();
  await accept(0);
  expect(connects()).toBe(2);
  const socket = transport.webSocket;
  setActivityMountList(['doc']);
  setActivityMountList([]);
  expect(provider.isAttached).toBe(false);
  expect(peer.isAttached).toBe(true);
  expect(transport.status).toBe(WebSocketStatus.Connected);
  expect(disconnects()).toBe(1);

  setActivityMountList(['doc']);

  expect(provider.isAttached).toBe(true);
  expect(transport.webSocket).toBe(socket);
  expect(clients).toHaveLength(1);
  expect(connects()).toBe(3);
  setActivityMountList(['doc']);
  expect(connects()).toBe(3);
  expect(disconnects()).toBe(1);
});

test.each(['connecting', 'connected'])(
  'rapid reactivation preserves the shared %s socket',
  async (state) => {
    const { provider, peer, transport, clients, accept } = await createConnection();
    if (state === 'connected') await accept(0);
    const socket = transport.webSocket;
    setActivityMountList(['doc']);
    setActivityMountList([]);
    expect(provider.isAttached).toBe(false);
    expect(peer.isAttached).toBe(true);

    setActivityMountList(['doc']);
    setActivityMountList([]);
    setActivityMountList(['doc']);
    if (state === 'connecting') await accept(0);

    expect(provider.isAttached).toBe(true);
    expect(transport.webSocket).toBe(socket);
    expect(clients).toHaveLength(1);
    expect(transport.shouldConnect).toBe(true);
  },
);

test('demoting again while the session closes prevents document reattachment on resume', async () => {
  const { provider, peer, lifecycle, transport, clients, accept } = await createConnection();
  await accept(0);
  setActivityMountList(['doc']);
  lifecycle.suspendNow();
  await vi.waitFor(() => expect(lifecycle.isSuspended).toBe(true), { interval: 5 });
  setActivityMountList([]);
  setActivityMountList(['doc']);
  setActivityMountList([]);

  await vi.waitFor(() => expect(transport.status).toBe(WebSocketStatus.Disconnected), {
    interval: 5,
  });
  lifecycle.resume();
  await accept(1);

  expect(clients).toHaveLength(2);
  expect(provider.isAttached).toBe(false);
  expect(peer.isAttached).toBe(true);
});

test('activation during page suspension defers document attachment until resume', async () => {
  const { provider, lifecycle, transport, clients, accept } = await createConnection();
  await accept(0);
  setActivityMountList(['doc']);
  setActivityMountList([]);
  lifecycle.suspendNow();
  await vi.waitFor(() => expect(lifecycle.isSuspended).toBe(true), { interval: 5 });
  await vi.waitFor(() => expect(transport.status).toBe(WebSocketStatus.Disconnected), {
    interval: 5,
  });

  setActivityMountList(['doc']);

  expect(clients).toHaveLength(1);
  expect(transport.shouldConnect).toBe(false);
  expect(provider.isAttached).toBe(false);
  lifecycle.resume();
  await accept(1);
  expect(provider.isAttached).toBe(true);
});

test('page suspension closes the transport after rapid document activation', async () => {
  const { provider, lifecycle, transport, clients, accept } = await createConnection();
  await accept(0);
  setActivityMountList(['doc']);
  setActivityMountList([]);
  setActivityMountList(['doc']);

  lifecycle.suspendNow();
  await vi.waitFor(() => expect(lifecycle.isSuspended).toBe(true), { interval: 5 });
  await vi.waitFor(() => expect(transport.status).toBe(WebSocketStatus.Disconnected), {
    interval: 5,
  });

  expect(clients).toHaveLength(1);
  expect(transport.shouldConnect).toBe(false);
  expect(provider.isAttached).toBe(false);
});
