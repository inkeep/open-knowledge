import {
  type Connection,
  Hocuspocus,
  IncomingMessage,
  MessageType,
  OutgoingMessage,
  type WebSocketLike,
} from '@hocuspocus/server';
import { expect, type TestContext, test, vi } from 'vitest';
import { writeSyncStep1 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { pageOpenLimitProtocol } from './page-open-limit-protocol.ts';
import { installSyncStep1Guard } from './sync-step1-guard.ts';

function request(address: string, reply = false) {
  const out = new OutgoingMessage(address);
  if (reply) out.createSyncReplyMessage();
  else out.createSyncMessage();
  const doc = new Y.Doc();
  if (reply) doc.getText('source').insert(0, 'newer');
  writeSyncStep1(out.encoder, doc);
  doc.destroy();
  return out.toUint8Array();
}

const first = 'notes.md\0sessA';
const second = 'notes.md\0sessB';

function record({ onTestFinished }: TestContext, now = () => performance.now()) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const server = new Hocuspocus({ quiet: true });
  const connect = server.handleConnection.bind(server);
  const frames: Uint8Array[] = [];
  const refuseAtHandoff = new Set<string>();
  server.handleConnection = (...args) => {
    const native = connect(...args);
    native.handleMessage = (frame) => {
      frames.push(frame);
      if (refuseAtHandoff.size === 0) return;
      const target = new IncomingMessage(frame).readVarString();
      if (refuseAtHandoff.has(target)) socket.send(refusal(target));
    };
    return native;
  };
  installSyncStep1Guard(server, { now });
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(_data: Parameters<WebSocketLike['send']>[0]) {},
    close: vi.fn(),
  };
  const client = server.handleConnection(socket, new Request('http://localhost/collab'));
  onTestFinished(() => {
    client.handleClose();
    expect(socket.close).not.toHaveBeenCalled();
  });
  const sync = (address: string, reply = false) => {
    const frame = request(address, reply);
    client.handleMessage(frame);
    return frame;
  };
  const serve = (address: string) => {
    sync(address);
    socket.send(request(address));
  };
  const addresses = () => frames.map((frame) => new IncomingMessage(frame).readVarString());
  return { client, socket, sync, serve, frames, addresses, refuseAtHandoff };
}

test('one page admits 24 across sessions and delivers only the latest waiting vector per session', (context) => {
  const { sync, frames } = record(context);
  for (let i = 0; i < 24; i++) sync(i % 2 ? first : second);
  sync(first);
  const sibling = sync(second);
  const latest = sync(first, true);
  expect(frames).toHaveLength(24);
  vi.advanceTimersByTime(1_999);
  expect(frames).toHaveLength(24);
  vi.advanceTimersByTime(1);
  expect(frames[24]).toBe(latest);
  vi.advanceTimersByTime(2_000);
  expect(frames.slice(24)).toEqual([latest, sibling]);
  expect(vi.getTimerCount()).toBe(0);
});

const session = (i: number) => `notes.md\0sess${i}`;

test('first syncs of new sessions on one page wait only for the socket budget', (context) => {
  const { sync, addresses } = record(context);
  const sessions = Array.from({ length: 130 }, (_, i) => session(i));
  for (const address of sessions) sync(address);
  expect(addresses()).toEqual(sessions.slice(0, 120));
  vi.advanceTimersByTime(499);
  expect(addresses()).toEqual(sessions.slice(0, 129));
  vi.advanceTimersByTime(1);
  expect(addresses()).toEqual(sessions);
  expect(vi.getTimerCount()).toBe(0);
});

test("a repeat waiting for its page holds back neither a sibling session's first sync nor that sync's charge to the page", (context) => {
  const { sync, frames } = record(context);
  for (let i = 0; i < 24; i++) sync(first);
  const repeat = sync(first);
  const sibling = sync(second);
  expect(frames).toHaveLength(25);
  expect(frames[24]).toBe(sibling);
  vi.advanceTimersByTime(3_999);
  expect(frames).toHaveLength(25);
  vi.advanceTimersByTime(1);
  expect(frames.slice(25)).toEqual([repeat]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a repeat on one page goes out while an earlier repeat on another page waits for its own page', (context) => {
  const { sync, frames } = record(context);
  sync('other');
  for (let i = 0; i < 24; i++) sync(first);
  const waiting = sync(first);
  const repeat = sync('other');
  expect(frames.slice(25)).toEqual([repeat]);
  vi.advanceTimersByTime(2_000);
  expect(frames.slice(26)).toEqual([waiting]);
  expect(vi.getTimerCount()).toBe(0);
});

test('repeats stay paced by their page after first syncs of other sessions spend it', (context) => {
  const { sync, frames } = record(context);
  for (let i = 0; i < 30; i++) sync(session(i));
  const repeat = sync(session(0));
  expect(frames).toHaveLength(30);
  vi.advanceTimersByTime(13_999);
  expect(frames).toHaveLength(30);
  vi.advanceTimersByTime(1);
  expect(frames.slice(30)).toEqual([repeat]);
  expect(vi.getTimerCount()).toBe(0);
});

function spendSocket(sync: (address: string) => void) {
  for (let i = 0; i < 120; i++) sync(`page-${i}`);
}

test('a clear socket admits 120 immediately and drains 80 and 120 ready first syncs in 4 and 6 seconds', (context) => {
  const { sync, addresses } = record(context);
  spendSocket(sync);
  const waiting = Array.from({ length: 120 }, (_, i) => `new-${i}`);
  for (const address of waiting) sync(address);
  expect(addresses()).toHaveLength(120);
  vi.advanceTimersByTime(3_999);
  expect(addresses().slice(120)).toEqual(waiting.slice(0, 79));
  vi.advanceTimersByTime(1);
  expect(addresses().slice(120)).toEqual(waiting.slice(0, 80));
  vi.advanceTimersByTime(2_000);
  expect(addresses().slice(120)).toEqual(waiting);
});

test('refills serve waiting document heads before arrivals, with first syncs ahead of repeats on other pages', (context) => {
  let time = 0;
  const { sync, frames } = record(context, () => time);
  spendSocket(sync);
  const repeat = sync('page-0');
  const sibling = sync('page-0\0session');
  sync('alpha');
  const beta = sync('beta');
  const latest = sync('alpha', true);
  const anotherRepeat = sync('page-1');
  time = 50;
  const arrival = sync('gamma');
  expect(frames.slice(120)).toEqual([latest]);
  time = 200;
  const fresh = sync('delta');
  expect(frames.slice(120)).toEqual([latest, beta, arrival, repeat]);
  time = 350;
  vi.advanceTimersByTime(50);
  expect(frames.slice(120)).toEqual([latest, beta, arrival, repeat, sibling, fresh, anotherRepeat]);
});

test('at the entry cap the oldest waiting repeat is dropped', (context) => {
  const { sync, addresses } = record(context);
  spendSocket(sync);
  const waiting = Array.from({ length: 257 }, (_, i) => `new-${i}`);
  waiting[1] = 'page-2';
  waiting[4] = 'page-3';
  for (const address of waiting) sync(address);
  expect(addresses()).toHaveLength(120);
  vi.advanceTimersByTime(13_000);
  expect(addresses().slice(120)).toEqual([
    ...waiting.filter((address) => address.startsWith('new-')),
    'page-3',
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

const MiB = 1024 * 1024;
const heldBytes = 4 * MiB;

function padded(address: string, bytes: number) {
  const frame = new Uint8Array(bytes);
  frame.set(request(address));
  return frame;
}

test.for(['arrival', 'replacement'])(
  'waiting requests hold at most 4 MiB, making room by dropping the oldest repeats (%s)',
  (growth, context) => {
    const { client, sync, addresses } = record(context);
    spendSocket(sync);
    const hold = (address: string, bytes: number) => client.handleMessage(padded(address, bytes));
    if (growth === 'arrival') {
      hold('page-0', 1.5 * MiB);
      hold('page-1', 1.5 * MiB);
      hold('new-0', 1.5 * MiB);
    } else {
      hold('new-0', 3 * MiB);
      sync('page-0');
      sync('page-1');
      hold('page-0', MiB);
    }
    expect(addresses()).toHaveLength(120);
    vi.advanceTimersByTime(1_000);
    expect(addresses().slice(120)).toEqual(['new-0', 'page-1']);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test('replacing a waiting repeat counts only the newer frame toward the 4 MiB budget', (context) => {
  const { client, sync, addresses } = record(context);
  spendSocket(sync);
  client.handleMessage(padded('new-0', 3 * MiB));
  for (let i = 0; i < 4; i++) client.handleMessage(padded('page-0', MiB / 2));
  expect(addresses()).toHaveLength(120);
  vi.advanceTimersByTime(1_000);
  expect(addresses().slice(120)).toEqual(['new-0', 'page-0']);
  expect(vi.getTimerCount()).toBe(0);
});

test('a repeat larger than the whole budget is dropped rather than sent ahead of its pace', (context) => {
  const { client, sync, addresses } = record(context);
  spendSocket(sync);
  sync('new-0');
  client.handleMessage(padded('page-0', heldBytes + 1));
  expect(addresses()).toHaveLength(120);
  vi.advanceTimersByTime(1_000);
  expect(addresses().slice(120)).toEqual(['new-0']);
  expect(vi.getTimerCount()).toBe(0);
});

test.for(['entry', 'byte', 'single frame'])(
  'when only first syncs wait and the %s budget is exceeded, the oldest is sent at once and the rest keep their pace',
  (budget, context) => {
    const { client, sync, addresses } = record(context);
    spendSocket(sync);
    const hold = (address: string, bytes: number) => client.handleMessage(padded(address, bytes));
    const waiting =
      budget === 'entry'
        ? Array.from({ length: 257 }, (_, i) => `new-${i}`)
        : budget === 'byte'
          ? ['new-0', 'new-1', 'new-2']
          : ['new-0', 'new-1'];
    if (budget === 'entry') for (const address of waiting.slice(0, 256)) sync(address);
    if (budget === 'byte') {
      hold('new-0', 2 * MiB);
      hold('new-1', heldBytes - 2 * MiB);
    }
    expect(addresses()).toHaveLength(120);
    if (budget === 'entry') sync('new-256');
    if (budget === 'byte') sync('new-2');
    if (budget === 'single frame') hold('new-0', heldBytes + 1);
    expect(addresses().slice(120)).toEqual(['new-0']);
    if (budget === 'single frame') sync('new-1');
    expect(addresses().slice(120)).toEqual(['new-0']);
    vi.advanceTimersByTime(49);
    expect(addresses().slice(120)).toEqual(['new-0']);
    vi.advanceTimersByTime(13_000);
    expect(addresses().slice(120)).toEqual(waiting);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.for(['closed', 'sent'])(
  'a request that left the queue no longer counts against the byte budget (%s)',
  (left, context) => {
    const { client, sync, addresses } = record(context);
    spendSocket(sync);
    client.handleMessage(padded('new-0', 3 * MiB));
    if (left === 'closed')
      client.handleMessage(new OutgoingMessage('new-0').writeCloseMessage('done').toUint8Array());
    else vi.advanceTimersByTime(50);
    const count = addresses().length;
    client.handleMessage(padded('new-1', 3 * MiB));
    expect(addresses()).toHaveLength(count);
    vi.advanceTimersByTime(1_000);
    expect(addresses().slice(count)).toEqual(['new-1']);
    expect(vi.getTimerCount()).toBe(0);
  },
);

const limit = 8 * 1024 * 1024;

test('only complete sync requests wait above the send threshold, until the next 250 ms sample', (context) => {
  const { client, socket, frames, sync } = record(context);
  socket.bufferedAmount = limit + 1;
  const waiting = sync(first);
  const header = new OutgoingMessage(first).createSyncMessage().toUint8Array();
  const pass = [
    Uint8Array.of(...header, 1, 2, 0, 0),
    new OutgoingMessage(first).createSyncMessage().writeUpdate(Uint8Array.of(0, 0)).toUint8Array(),
    Uint8Array.of(1, 97, MessageType.Awareness, 1, 0),
    auth(first, 'open'),
    new OutgoingMessage(first).writeAuthenticated(true).toUint8Array(),
    new OutgoingMessage(second).writeCloseMessage('done').toUint8Array(),
    new OutgoingMessage(first).writeStateless('status').toUint8Array(),
    new Uint8Array(),
    Uint8Array.of(0x80),
    Uint8Array.of(10, 1),
    header,
    Uint8Array.of(...header, 0x80),
    waiting.subarray(0, -1),
    Uint8Array.of(...header, 0, 1, 1),
  ];
  for (const frame of pass) client.handleMessage(frame);
  expect(frames).toEqual(pass);
  vi.advanceTimersByTime(250);
  socket.bufferedAmount = limit;
  vi.advanceTimersByTime(249);
  expect(frames).toEqual(pass);
  vi.advanceTimersByTime(1);
  expect(frames.slice(pass.length)).toEqual([waiting]);
  expect(vi.getTimerCount()).toBe(0);
});

test.for(['incoming close', 'outgoing close'])(
  '%s cancels only the addressed request and gives reattachment first-sync priority',
  (end, context) => {
    const { sync, client, socket, frames } = record(context);
    sync(first);
    sync(second);
    sync('other');
    socket.bufferedAmount = limit + 1;
    sync(first);
    const remaining = sync(second);
    const close = new OutgoingMessage(first).writeCloseMessage('done').toUint8Array();
    function retire() {
      if (end === 'incoming close') client.handleMessage(close);
      if (end === 'outgoing close') socket.send(close);
    }
    retire();
    const count = frames.length;
    expect(vi.getTimerCount()).toBe(1);
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(250);
    expect(frames.slice(count)).toEqual([remaining]);
    socket.bufferedAmount = limit + 1;
    const other = sync('other');
    const replacement = sync(first, true);
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(250);
    expect(frames.slice(count + 1)).toEqual([replacement, other]);
    socket.bufferedAmount = limit + 1;
    sync(first);
    expect(vi.getTimerCount()).toBe(1);
    retire();
    expect(vi.getTimerCount()).toBe(0);
  },
);

function refusal(address: string) {
  return new OutgoingMessage(address).writePermissionDenied('permission-denied').toUint8Array();
}

test('an edit refusal on a served session keeps its waiting refresh', (context) => {
  const { sync, serve, socket, frames } = record(context);
  serve(first);
  socket.bufferedAmount = limit + 1;
  const refresh = sync(first);
  socket.send(refusal(first));
  const count = frames.length;
  expect(vi.getTimerCount()).toBe(1);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([refresh]);
});

test('an edit refusal on a served session leaves its later refreshes paced as repeats', (context) => {
  const { sync, serve, socket, frames } = record(context);
  serve(first);
  sync('other');
  socket.send(refusal(first));
  const count = frames.length;
  socket.bufferedAmount = limit + 1;
  const other = sync('other');
  const refresh = sync(first, true);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([other, refresh]);
});

test('a refusal before a session is served cancels its waiting first sync and leaves it first-sync on return', (context) => {
  const { sync, socket, frames } = record(context);
  sync('other');
  socket.bufferedAmount = limit + 1;
  sync(first);
  const survivor = sync(second);
  socket.send(refusal(first));
  const count = frames.length;
  expect(vi.getTimerCount()).toBe(1);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([survivor]);
  socket.bufferedAmount = limit + 1;
  const other = sync('other');
  const retry = sync(first, true);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count + 1)).toEqual([retry, other]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a refusal sent while a first sync is handed off leaves the session first-sync on return', (context) => {
  const { sync, socket, frames, refuseAtHandoff } = record(context);
  sync('other');
  refuseAtHandoff.add(first);
  sync(first);
  refuseAtHandoff.delete(first);
  const count = frames.length;
  socket.bufferedAmount = limit + 1;
  const other = sync('other');
  const retry = sync(first);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([retry, other]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a refusal after a first sync is handed off but before it is served drops its waiting refresh and leaves it first-sync on return', (context) => {
  const { sync, socket, frames } = record(context);
  sync('other');
  sync(first);
  socket.bufferedAmount = limit + 1;
  sync(first, true);
  socket.send(refusal(first));
  const count = frames.length;
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([]);
  socket.bufferedAmount = limit + 1;
  const other = sync('other');
  const retry = sync(first);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([retry, other]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a session closed after it was served and reopened is retired by a refusal of the reopen', (context) => {
  const { client, sync, serve, socket, frames } = record(context);
  sync('other');
  serve(first);
  client.handleMessage(new OutgoingMessage(first).writeCloseMessage('done').toUint8Array());
  sync(first);
  socket.send(refusal(first));
  const count = frames.length;
  socket.bufferedAmount = limit + 1;
  const other = sync('other');
  const retry = sync(first);
  socket.bufferedAmount = 0;
  vi.advanceTimersByTime(250);
  expect(frames.slice(count)).toEqual([retry, other]);
  expect(vi.getTimerCount()).toBe(0);
});

function auth(address: string, token: string) {
  const message = new IncomingMessage(new Uint8Array());
  message.writeVarString(address);
  message.writeVarUint(MessageType.Auth);
  message.writeVarUint(0);
  message.writeVarString(token);
  return message.toUint8Array();
}

test.for(['both', 'first closes', 'second closes', 'retirement', 'refusal'])(
  'delivers the stored page independently to each live session (%s)',
  async (scenario, { onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const connections = new Map<string, Connection>();
    const denied = Promise.withResolvers<string>();
    const attached = new Map<string, () => void>();
    const server = new Hocuspocus({
      quiet: true,
      async onAuthenticate({ token }) {
        if (token === 'refuse') throw { reason: 'permission-denied' };
      },
      async onLoadDocument({ document }) {
        document.getText('source').insert(0, 'Stored content');
      },
      async connected({ connection }) {
        connections.set(connection.messageAddress, connection);
        attached.get(connection.messageAddress)?.();
      },
    });
    const native = server.handleConnection.bind(server);
    const dispatched: string[] = [];
    server.handleConnection = (...args) => {
      const client = native(...args);
      const handle = client.handleMessage.bind(client);
      client.handleMessage = (frame) => {
        const message = new IncomingMessage(frame);
        const address = message.readVarString();
        if (message.readVarUint() === MessageType.Sync) dispatched.push(address);
        handle(frame);
      };
      return client;
    };
    installSyncStep1Guard(server);
    const received = new Map<string, { text: string; at: number }>();
    const socket = {
      readyState: 1,
      bufferedAmount: limit + 1,
      close: vi.fn(),
      send(data: Parameters<WebSocketLike['send']>[0]) {
        const reply = new IncomingMessage(data);
        const address = reply.readVarString();
        const type = reply.readVarUint();
        if (type === MessageType.Auth && reply.readVarUint() === 1) denied.resolve(address);
        if (type !== MessageType.Sync || reply.readVarUint() !== 1) return;
        const doc = new Y.Doc();
        Y.applyUpdate(doc, reply.readVarUint8Array());
        received.set(address, { text: doc.getText('source').toString(), at: performance.now() });
        doc.destroy();
      },
    };
    const client = server.handleConnection(socket, new Request('http://localhost/collab'));
    onTestFinished(async () => {
      client.handleClose();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(server.unloadingDocuments.values());
    });
    const attach = async (address: string) => {
      const ready = Promise.withResolvers<void>();
      attached.set(address, ready.resolve);
      client.handleMessage(auth(address, 'open'));
      await ready.promise;
      expect(connections.get(address)?.webSocket).toBe(socket);
    };
    await attach(second);
    if (scenario === 'refusal') client.handleMessage(auth(first, 'refuse'));
    else await attach(first);
    client.handleMessage(request(first));
    client.handleMessage(request(second));
    expect(dispatched).toEqual([]);
    expect(received.size).toBe(0);
    if (scenario === 'refusal') expect(await denied.promise).toBe(first);
    if (scenario === 'retirement') connections.get(first)?.close();
    if (scenario === 'first closes' || scenario === 'second closes') {
      const closing = scenario === 'first closes' ? first : second;
      client.handleMessage(new OutgoingMessage(closing).writeCloseMessage('done').toUint8Array());
      await connections.get(closing)?.waitForPendingMessages();
    }
    const live =
      scenario === 'both' ? [first, second] : [scenario === 'second closes' ? first : second];
    if (scenario !== 'both') {
      const fresh = 'notes.md\0sessC';
      await attach(fresh);
      client.handleMessage(request(fresh));
      live.push(fresh);
    }
    expect(dispatched).toEqual([]);
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(250);
    expect(dispatched).toEqual(live);
    await Promise.all(live.map((address) => connections.get(address)?.waitForPendingMessages()));
    expect(received.size).toBe(live.length);
    for (const address of live)
      expect(received.get(address)).toEqual({ text: 'Stored content', at: 250 });
    expect(socket.close).not.toHaveBeenCalled();
  },
);

test.for([
  { file: false, reason: 'document-open-too-large', expected: 'resident-limit' },
  { file: true, reason: 'document-open-failed', expected: 'permission-denied' },
])(
  'preserves $expected negotiation and releases inside a send without dispatching another request',
  ({ file, reason, expected }, { onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const sent: unknown[] = [];
    const transport = {
      readyState: 1,
      bufferedAmount: limit + 1,
      close: vi.fn(),
      send(data: Parameters<WebSocketLike['send']>[0]) {
        expect(this).toBe(transport);
        sent.push(data);
        if (data === unchanged) {
          client.handleClose(event);
          expect(transport.send).toBe(previousSend);
        }
      },
    };
    const protocol = pageOpenLimitProtocol(transport, file);
    const previousSend = transport.send;
    const previousClose = transport.close;
    const unchanged = new OutgoingMessage(second).writeStateless('ready').toUint8Array();
    const event = { code: 1000, reason: 'finished' };
    const server = new Hocuspocus({ quiet: true });
    const connect = server.handleConnection.bind(server);
    const native = connect(transport, new Request('http://localhost/collab'));
    onTestFinished(() => {
      native.handleClose();
    });
    const ping = native.pingInterval;
    const close = vi.spyOn(native, 'handleClose');
    const dispatched: Uint8Array[] = [];
    native.handleMessage = function (frame) {
      expect(this).toBe(native);
      dispatched.push(frame);
      transport.send(unchanged);
    };
    server.handleConnection = function (socket) {
      expect(this).toBe(server);
      expect(socket).toBe(transport);
      return native;
    };
    installSyncStep1Guard(server);
    const client = server.handleConnection(protocol.socket, new Request('http://localhost/collab'));
    onTestFinished(() => {
      close.mockRestore();
    });
    expect(client).toBe(native);
    expect(client.pingInterval).toBe(ping);
    expect(transport.close).toBe(previousClose);
    expect(transport.send).not.toBe(previousSend);
    client.handleMessage(request(first));
    const survivor = request(second);
    client.handleMessage(survivor);
    client.handleMessage(request('other'));
    transport.send(new OutgoingMessage(first).writePermissionDenied(reason).toUint8Array());
    expect(sent).toHaveLength(1);
    const denial = new IncomingMessage(sent[0]);
    expect(denial.readVarString()).toBe(first);
    expect(denial.readVarUint()).toBe(MessageType.Auth);
    expect(denial.readVarUint()).toBe(1);
    expect(denial.readVarString()).toBe(expected);
    transport.bufferedAmount = 0;
    vi.advanceTimersByTime(250);
    expect(dispatched).toEqual([survivor]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(unchanged);
    expect(transport.send).toBe(previousSend);
    expect(transport.close).toBe(previousClose);
    expect(vi.getTimerCount()).toBe(0);
    client.handleClose();
    expect(close.mock.calls).toEqual([[event], [undefined]]);
    expect(close.mock.contexts).toEqual([native, native]);
  },
);

test.for(['replaced', 'new'])(
  'an authenticated connection whose only inbound frames are held sync requests stays open until they stop (%s requests)',
  async (held, { onTestFinished }) => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const timeout = 10_000;
    const attached = Promise.withResolvers<void>();
    const server = new Hocuspocus({
      quiet: true,
      timeout,
      async connected() {
        attached.resolve();
      },
    });
    const native = server.handleConnection.bind(server);
    const dispatched: Uint8Array[] = [];
    server.handleConnection = (...args) => {
      const client = native(...args);
      const handle = client.handleMessage.bind(client);
      client.handleMessage = (frame) => {
        dispatched.push(frame);
        handle(frame);
      };
      return client;
    };
    installSyncStep1Guard(server);
    const socket = {
      readyState: 1,
      bufferedAmount: limit + 1,
      close: vi.fn(),
      send(_data: Parameters<WebSocketLike['send']>[0]) {},
    };
    const client = server.handleConnection(socket, new Request('http://localhost/collab'));
    onTestFinished(async () => {
      client.handleClose();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(server.unloadingDocuments.values());
    });
    client.handleMessage(auth(first, 'open'));
    await attached.promise;
    const authenticated = dispatched.length;
    for (let elapsed = 0; elapsed < 3 * timeout; elapsed += timeout / 2) {
      client.handleMessage(request(held === 'new' ? `notes.md\0held${elapsed}` : first));
      await vi.advanceTimersByTimeAsync(timeout / 2);
    }
    expect(dispatched).toHaveLength(authenticated);
    expect(socket.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * timeout);
    expect(socket.close.mock.calls).toEqual([[expect.any(Number), 'Connection Timeout']]);
  },
);
