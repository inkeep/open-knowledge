import { setTimeout as delay } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { Server, type ServerConfiguration } from '@hocuspocus/server';
import { afterEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { stampHumanAwarenessStates } from '../../../server/src/presence-awareness';

const providers: HocuspocusProvider[] = [];
let server: Server | undefined;
let incoming = 0;

afterEach(async () => {
  for (const provider of providers.splice(0)) {
    provider.destroy();
    provider.document.destroy();
  }
  await server?.destroy();
  server = undefined;
});

function createNodeServer(configuration: Partial<ServerConfiguration>): Server {
  const bunShim = Object.getOwnPropertyDescriptor(globalThis, 'Bun');
  Reflect.deleteProperty(globalThis, 'Bun');
  try {
    return new Server(configuration);
  } finally {
    if (bunShim) Object.defineProperty(globalThis, 'Bun', bunShim);
  }
}

async function connect(initialState?: Record<string, unknown>) {
  if (!server) {
    incoming = 0;
    server = createNodeServer({
      port: 0,
      address: '127.0.0.1',
      quiet: true,
      stopOnSignals: false,
      beforeHandleAwareness({ states }) {
        incoming += 1;
        stampHumanAwarenessStates(states, {
          principalId: 'authenticated-principal',
          displayName: 'Ada',
          tabSessionId: 'authenticated-tab',
        });
      },
    });
    await server.listen();
  }
  const document = new Y.Doc();
  const awareness = new Awareness(document);
  if (initialState) awareness.setLocalState(initialState);
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${server.address.port}`,
    name: '__system__',
    document,
    awareness,
    WebSocketPolyfill: WebSocket,
  });
  providers.push(provider);
  await expect.poll(() => provider.isSynced).toBe(true);
  return provider;
}

test('userless presence settles after server removal instead of echoing forever', async () => {
  const provider = await connect();
  const awareness = provider.awareness;
  if (!awareness) throw new Error('expected awareness');
  const clientId = provider.document.clientID;
  awareness.setLocalState({});
  await expect.poll(() => incoming).toBeGreaterThanOrEqual(2);
  awareness.setLocalState({});
  const sentClock = awareness.meta.get(clientId)?.clock ?? 0;
  await expect.poll(() => awareness.meta.get(clientId)?.clock).toBeGreaterThan(sentClock);
  const settled = incoming;
  await delay(150);
  expect(incoming).toBe(settled);
  expect(awareness.getLocalState()).toEqual({});
  expect(server?.hocuspocus.documents.get('__system__')?.awareness.getStates().has(clientId)).toBe(
    false,
  );
});

test('local presence, removal and reconnect still reach another client', async () => {
  const first = await connect({ user: { name: 'Forged', principalId: 'forged' } });
  const second = await connect();
  const clientId = first.document.clientID;
  const remote = () => second.awareness?.getStates().get(clientId);
  first.setAwarenessField('user', { name: 'Forged', principalId: 'forged' });
  await expect.poll(remote).toMatchObject({
    user: { name: 'Ada', principalId: 'authenticated-principal' },
  });
  first.configuration.websocketProvider.disconnect();
  await expect.poll(remote).toBeUndefined();
  await first.configuration.websocketProvider.connect();
  await expect.poll(() => first.isSynced).toBe(true);
  await expect.poll(remote, { timeout: 20_000 }).toMatchObject({ user: { name: 'Ada' } });
  first.awareness?.setLocalState(null);
  await expect.poll(remote).toBeUndefined();
  first.awareness?.setLocalState({ user: { name: 'Forged' } });
  await expect.poll(remote).toMatchObject({ user: { name: 'Ada' } });
});
