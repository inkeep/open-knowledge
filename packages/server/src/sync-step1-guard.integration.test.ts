import { once } from 'node:events';
import { createServer } from 'node:http';
import { Hocuspocus, IncomingMessage, MessageType, OutgoingMessage } from '@hocuspocus/server';
import { expect, type TestContext, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { messageYjsSyncStep2, messageYjsUpdate, writeSyncStep1 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { createBrainCollaboration } from './brain-collaboration.ts';
import { connectCollabDocClient } from './collab-doc-client.test-helper.ts';
import { createCollaborationHost } from './collaboration-host.ts';
import { createTestLogger } from './logger.ts';

const page = 'notes.md';
const address = `${page}\0reader`;

async function listen({ onTestFinished, signal }: TestContext, scope: string, content = '') {
  const hocuspocus = createBrainCollaboration({
    quiet: true,
    persistence: {
      extension: {
        async onLoadDocument({ document }) {
          if (content) document.getText('source').insert(0, content);
        },
        async onAuthenticate({ token, connectionConfig }) {
          if (token === 'refused') throw new Error('refused');
          connectionConfig.readOnly = token === 'readonly';
        },
        async onStateless({ connection, payload }) {
          connection.sendStateless(payload);
        },
      },
    },
  });
  const host = createCollaborationHost({ hocuspocus, log: createTestLogger() });
  const server = createServer();
  server.on('upgrade', host.handleUpgrade);
  onTestFinished(async () => {
    await host.shutdown();
    await Promise.all([
      new Promise<void>((resolve) => host.wss.close(() => resolve())),
      server[Symbol.asyncDispose](),
    ]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal });
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('Expected a TCP listener');

  const doc = new Y.Doc();
  const reader = new WebSocket(`ws://127.0.0.1:${bound.port}/collab`);
  onTestFinished(async () => {
    doc.destroy();
    if (reader.readyState === WebSocket.CLOSED) return;
    const closed = once(reader, 'close');
    reader.terminate();
    await closed;
  });
  await once(reader, 'open', { signal });
  const auth = new IncomingMessage(new Uint8Array());
  auth.writeVarString(address);
  auth.writeVarUint(MessageType.Auth);
  auth.writeVarUint(0);
  auth.writeVarString(scope);
  reader.send(auth.toUint8Array());
  const [data] = await once(reader, 'message', { signal });
  const grant = new IncomingMessage(data);
  expect(grant.readVarString()).toBe(address);
  expect(grant.readVarUint()).toBe(MessageType.Auth);
  expect(grant.readVarUint()).toBe(2);
  expect(grant.readVarString()).toBe(scope);

  let replies = 0;
  const edits: string[] = [];
  reader.on('message', (bytes: Buffer) => {
    const message = new IncomingMessage(bytes);
    if (message.readVarString() !== address) return;
    const type = message.readVarUint();
    if (type === MessageType.Stateless) {
      reader.emit('marker', message.readVarString());
      return;
    }
    if (type !== MessageType.Sync) return;
    const kind = message.readVarUint();
    if (kind !== messageYjsSyncStep2 && kind !== messageYjsUpdate) return;
    Y.applyUpdate(doc, message.readVarUint8Array());
    if (kind === messageYjsSyncStep2) {
      replies++;
      reader.emit('synced');
    } else edits.push(doc.getText('source').toString());
  });
  const sync = () => {
    const frame = new OutgoingMessage(address).createSyncMessage();
    writeSyncStep1(frame.encoder, doc);
    reader.send(frame.toUint8Array());
  };
  const checkpoint = async (label: string) => {
    const marker = once(reader, 'marker', { signal });
    reader.send(new OutgoingMessage(address).writeStateless(label).toUint8Array());
    expect(await marker).toEqual([label]);
  };
  await checkpoint('ready');
  const [transport] = host.wss.clients;
  return {
    reader,
    transport,
    port: bound.port,
    sync,
    checkpoint,
    edits,
    doc,
    replies: () => replies,
  };
}

test.for(['read-write', 'readonly'])(
  'paces repeated sync while peer edits reach a %s subscriber',
  async (scope, context) => {
    const subscriber = await listen(context, scope);
    const peer = await connectCollabDocClient({ port: subscriber.port, documentName: page });
    context.onTestFinished(() => peer.close());
    expect(await peer.handshake()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance'] });
    context.onTestFinished(() => {
      vi.useRealTimers();
    });
    const expected: string[] = [];
    for (let second = 0; second < 5; second++) {
      const text = `edit ${second}`;
      expected.push(text);
      const saved = peer.replaceSource(text);
      for (let request = 0; request < 100; request++) subscriber.sync();
      expect(await saved).toBe(true);
      await subscriber.checkpoint(text);
      vi.advanceTimersByTime(1_000);
    }
    expect(subscriber.edits).toEqual(expected);
    expect(subscriber.doc.getText('source').toString()).toBe(peer.doc.getText('source').toString());
    await context.annotate(
      `${scope}: ${subscriber.replies()} replies, ${subscriber.edits.length} peer edits`,
    );
    expect(subscriber.replies()).toBe(26);
  },
);

test('the retained page sync completes when the WebSocket reader drains', async (context) => {
  const threshold = 8 * 1024 * 1024;
  const dispatched: number[] = [];
  const connect = Hocuspocus.prototype.handleConnection;
  const probe = vi.spyOn(Hocuspocus.prototype, 'handleConnection').mockImplementation(function (
    this: Hocuspocus,
    ...args
  ) {
    const client = connect.apply(this, args);
    const [socket] = args;
    const handle = client.handleMessage.bind(client);
    client.handleMessage = (frame) => {
      const message = new IncomingMessage(frame);
      if (
        socket instanceof WebSocket &&
        message.readVarString() === address &&
        message.readVarUint() === MessageType.Sync
      )
        dispatched.push(socket.bufferedAmount);
      return handle(frame);
    };
    return client;
  });
  context.onTestFinished(() => {
    probe.mockRestore();
  });
  const { reader, transport, sync, doc, replies } = await listen(
    context,
    'readonly',
    'Ready after drain',
  );
  const readBuffer = (): number => Reflect.get(WebSocket.prototype, 'bufferedAmount', transport);
  const chunk = new OutgoingMessage(address).writeStateless('x'.repeat(450 * 1024)).toUint8Array();
  const fillCap = 32 * threshold;
  let filled = 0;
  const fill = () => {
    while (readBuffer() < threshold * 1.5 && filled < fillCap) {
      transport.send(chunk);
      filled += chunk.byteLength;
    }
  };
  const samples: number[] = [];
  const over = Promise.withResolvers<void>();
  const amounts = vi.spyOn(transport, 'bufferedAmount', 'get').mockImplementation(() => {
    if (samples.length < 2) fill();
    const bytes = readBuffer();
    samples.push(bytes);
    if (samples.length === 2) over.resolve();
    return bytes;
  });
  context.onTestFinished(() => {
    amounts.mockRestore();
  });
  reader.pause();
  fill();
  const peak = readBuffer();
  expect(peak).toBeGreaterThan(threshold);
  const arrived = once(transport, 'message', { signal: context.signal });
  sync();
  await arrived;
  expect(samples[0]).toBeGreaterThan(threshold);
  expect(dispatched).toEqual([]);
  await over.promise;
  expect(samples[1]).toBeGreaterThan(threshold);
  expect(dispatched).toEqual([]);
  const recovered = once(reader, 'synced', { signal: context.signal });
  reader.resume();
  await recovered;
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]).toBeLessThanOrEqual(threshold);
  expect(replies()).toBe(1);
  expect(doc.getText('source').toString()).toBe('Ready after drain');
  await context.annotate(
    `buffered bytes: sent ${filled}, peak ${Math.max(peak, ...samples)}, samples ${samples.join(', ')}, dispatch ${dispatched[0]}`,
  );
});

test('a session refused after its first sync was handed off is sent its sync reply first when it retries', async (context) => {
  const { reader, sync } = await listen(context, 'read-write');
  vi.useFakeTimers({ toFake: ['performance'] });
  context.onTestFinished(() => {
    vi.useRealTimers();
  });
  for (let request = 0; request < 24; request++) sync();
  const retry = `${page}\0retry`;
  const events: string[] = [];
  reader.on('message', (bytes: Buffer) => {
    const message = new IncomingMessage(bytes);
    if (message.readVarString() !== retry) return;
    const type = message.readVarUint();
    if (type === MessageType.Auth) {
      events.push(message.readVarUint() === 2 ? 'granted' : 'refused');
      reader.emit('retry-auth');
    } else if (type === MessageType.Stateless) {
      events.push(`marker ${message.readVarString()}`);
      reader.emit('retry-marker');
    } else if (type === MessageType.Sync && message.readVarUint() === messageYjsSyncStep2) {
      events.push('reply');
    }
  });
  const open = async (token: string) => {
    const auth = new IncomingMessage(new Uint8Array());
    auth.writeVarString(retry);
    auth.writeVarUint(MessageType.Auth);
    auth.writeVarUint(0);
    auth.writeVarString(token);
    const answered = once(reader, 'retry-auth', { signal: context.signal });
    reader.send(auth.toUint8Array());
    const request = new OutgoingMessage(retry).createSyncMessage();
    writeSyncStep1(request.encoder, new Y.Doc());
    reader.send(request.toUint8Array());
    await answered;
  };
  await open('refused');
  expect(events).toEqual(['refused']);
  await open('read-write');
  const marked = once(reader, 'retry-marker', { signal: context.signal });
  reader.send(new OutgoingMessage(retry).writeStateless('after').toUint8Array());
  await marked;
  expect(events).toEqual(['refused', 'granted', 'reply', 'marker after']);
});
