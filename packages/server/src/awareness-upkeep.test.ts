import { type Document, type Extension, Hocuspocus, MessageType } from '@hocuspocus/server';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type AwarenessUpkeep, createAwarenessUpkeep } from './awareness-upkeep.ts';

const REMOTE_CLIENT = 4242;

function frame(
  documentName: string,
  type: MessageType,
  write: (encoder: encoding.Encoder) => void,
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, documentName);
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

function awarenessUpdate(clientId: number, clock: number, state: object | null): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, clientId);
  encoding.writeVarUint(encoder, clock);
  encoding.writeVarString(encoder, JSON.stringify(state));
  return encoding.toUint8Array(encoder);
}

function awarenessClientsIn(data: Uint8Array): number[] {
  const decoder = decoding.createDecoder(data);
  decoding.readVarString(decoder);
  if (decoding.readVarUint(decoder) !== MessageType.Awareness) return [];
  const update = decoding.createDecoder(decoding.readVarUint8Array(decoder));
  const clients: number[] = [];
  for (let remaining = decoding.readVarUint(update); remaining > 0; remaining -= 1) {
    clients.push(decoding.readVarUint(update));
    decoding.readVarUint(update);
    decoding.readVarString(update);
  }
  return clients;
}

async function until(check: () => boolean, label: string): Promise<void> {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > 5_000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function load(hocuspocus: Hocuspocus, name: string): Promise<Document> {
  await hocuspocus.openDirectConnection(name);
  const document = hocuspocus.documents.get(name);
  if (!document) throw new Error(`${name} did not load`);
  return document;
}

interface Lifecycle {
  connected: number;
  disconnected: number;
}

async function connectPeer(hocuspocus: Hocuspocus, lifecycle: Lifecycle, name: string) {
  const received: Uint8Array[] = [];
  const connectedBefore = lifecycle.connected;
  const connection = hocuspocus.handleConnection(
    {
      send(data) {
        if (data instanceof Uint8Array) received.push(data);
      },
      close() {},
      readyState: 1,
    },
    new Request('http://localhost/collab'),
  );
  connection.handleMessage(
    frame(name, MessageType.Auth, (encoder) => {
      encoding.writeVarUint(encoder, 0);
      encoding.writeVarString(encoder, '');
    }),
  );
  await until(() => lifecycle.connected > connectedBefore, `${name} peer connection`);
  return {
    awarenessFramesFor(clientId: number) {
      return received.filter((data) => awarenessClientsIn(data).includes(clientId)).length;
    },
    announce(clock: number, state: object | null) {
      connection.handleMessage(
        frame(name, MessageType.Awareness, (encoder) =>
          encoding.writeVarUint8Array(encoder, awarenessUpdate(REMOTE_CLIENT, clock, state)),
        ),
      );
    },
    async close() {
      const disconnectedBefore = lifecycle.disconnected;
      connection.handleClose();
      await until(() => lifecycle.disconnected > disconnectedBefore, `${name} peer disconnect`);
    },
  };
}

describe('on-demand awareness upkeep', () => {
  let upkeep: AwarenessUpkeep;
  let hocuspocus: Hocuspocus;
  const lifecycle: Lifecycle = { connected: 0, disconnected: 0 };

  function start(extensions: Extension[] = []) {
    hocuspocus = new Hocuspocus({
      quiet: true,
      flushDelay: false,
      timeout: 10 * 60_000,
      extensions: [
        upkeep.extension,
        {
          async connected() {
            lifecycle.connected += 1;
          },
          async onDisconnect() {
            lifecycle.disconnected += 1;
          },
        },
        ...extensions,
      ],
    });
  }

  const peer = (name: string) => connectPeer(hocuspocus, lifecycle, name);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    upkeep = createAwarenessUpkeep();
    start();
  });

  afterEach(() => {
    hocuspocus.closeConnections();
    upkeep.destroy();
    vi.useRealTimers();
  });

  test('loaded documents arm no timer', async () => {
    await load(hocuspocus, '__system__');
    await load(hocuspocus, 'notes/one');

    expect(vi.getTimerCount()).toBe(0);
  });

  test('a document that fails to load leaves no timer behind', async () => {
    start([
      {
        async onLoadDocument() {
          throw new Error('load refused');
        },
      },
    ]);

    await expect(hocuspocus.openDirectConnection('notes/broken')).rejects.toThrow('load refused');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a server-local state with no peer to receive it arms nothing and is not renewed', async () => {
    const document = await load(hocuspocus, '__system__');
    const { awareness } = document;
    awareness.setLocalState({ agentPresence: {} });
    const clock = awareness.meta.get(awareness.clientID)?.clock;

    vi.advanceTimersByTime(60_000);

    expect(vi.getTimerCount()).toBe(0);
    expect(awareness.meta.get(awareness.clientID)?.clock).toBe(clock);
  });

  test('a server-local state is renewed for a connected peer until the state clears', async () => {
    const document = await load(hocuspocus, '__system__');
    const { awareness } = document;
    const connected = await peer('__system__');
    const connectionTimers = vi.getTimerCount();

    awareness.setLocalState({ agentPresence: {} });
    expect(vi.getTimerCount()).toBe(connectionTimers + 1);
    const announced = connected.awarenessFramesFor(awareness.clientID);

    vi.advanceTimersByTime(18_000);
    expect(connected.awarenessFramesFor(awareness.clientID)).toBe(announced + 1);
    vi.advanceTimersByTime(18_000);
    expect(connected.awarenessFramesFor(awareness.clientID)).toBe(announced + 2);

    awareness.setLocalState(null);
    expect(vi.getTimerCount()).toBe(connectionTimers);
    const cleared = connected.awarenessFramesFor(awareness.clientID);
    vi.advanceTimersByTime(60_000);
    expect(connected.awarenessFramesFor(awareness.clientID)).toBe(cleared);
  });

  test('the renewal timer stops when the last peer disconnects', async () => {
    const document = await load(hocuspocus, '__system__');
    document.awareness.setLocalState({ agentPresence: {} });
    const connected = await peer('__system__');
    expect(vi.getTimerCount()).toBe(2);

    await connected.close();

    expect(vi.getTimerCount()).toBe(0);
  });

  test('remote states from a connected peer arm no timer and leave when the peer closes', async () => {
    const document = await load(hocuspocus, 'notes/one');
    const connected = await peer('notes/one');
    const connectionTimers = vi.getTimerCount();

    connected.announce(1, { user: 'remote' });
    await until(() => document.awareness.getStates().has(REMOTE_CLIENT), 'remote state');
    expect(vi.getTimerCount()).toBe(connectionTimers);

    await connected.close();
    expect(document.awareness.getStates().has(REMOTE_CLIENT)).toBe(false);
  });

  test('stale remote states are removed while a renewal keeps the sweep running', async () => {
    const document = await load(hocuspocus, '__system__');
    const { awareness } = document;
    const connected = await peer('__system__');
    awareness.setLocalState({ agentPresence: {} });
    connected.announce(1, { user: 'remote' });
    await until(() => awareness.getStates().has(REMOTE_CLIENT), 'remote state');

    vi.advanceTimersByTime(27_000);
    expect(awareness.getStates().has(REMOTE_CLIENT)).toBe(true);

    vi.advanceTimersByTime(6_000);
    expect(awareness.getStates().has(REMOTE_CLIENT)).toBe(false);
    expect(awareness.getLocalState()).toEqual({ agentPresence: {} });
  });
});
