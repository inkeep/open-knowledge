import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { createDaemonLiveness } from './collaboration-liveness.ts';
import { bindGuardedDoc } from './doc-connection.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function seedDoc(): Promise<string> {
  const documentPath = `heartbeat-${crypto.randomUUID()}.md`;
  writeFileSync(join(server.contentDir, documentPath), '# Quiet\n');
  await awaitFileWatcherIndexed(server, documentPath);
  return documentPath;
}

test('a quiet direct daemon binding stays on one real socket past two timeout windows', async () => {
  const documentPath = await seedDoc();
  const sockets: WebSocket[] = [];
  const closed: number[] = [];
  const liveness = createDaemonLiveness();
  const tracked = vi.spyOn(liveness, 'track');
  class Socket extends WebSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
      this.addEventListener('close', () => closed.push(Date.now()));
    }
  }
  const connection = await bindGuardedDoc({
    serverUrl: server.baseUrl,
    documentPath,
    path: documentPath,
    liveness,
    transport: { fetch, WebSocketPolyfill: Socket },
  });
  const provider = tracked.mock.calls[0]?.[0];
  if (!provider) throw new Error('Expected the daemon provider');
  const counts: number[] = [];
  connection.onUnsyncedChanges((count) => counts.push(count));
  try {
    await connection.waitForIdle(5_000);
    await wait(65_000);
    await connection.waitForIdle(5_000);
    expect(sockets).toHaveLength(1);
    expect(closed).toEqual([]);
    expect(provider.awareness).toBeNull();
    expect(connection.readSource()).toBe('# Quiet\n');
    expect(counts.filter((count) => count === 1).length).toBeGreaterThanOrEqual(3);
    expect(counts.at(-1)).toBe(0);
    expect(connection.hasUnsyncedChanges).toBe(false);
  } finally {
    connection.destroy();
  }
}, 90_000);

test('a fallback acknowledgement cannot clear a source write still awaiting its own acknowledgement', async () => {
  const liveness = createDaemonLiveness();
  const tracked = vi.spyOn(liveness, 'track');
  const documentPath = await seedDoc();
  const connection = await bindGuardedDoc({
    serverUrl: server.baseUrl,
    documentPath,
    path: documentPath,
    liveness,
  });
  const provider = tracked.mock.calls[0]?.[0];
  if (!provider) throw new Error('Expected the daemon provider');
  try {
    await connection.waitForIdle(5_000);
    const acks: MessageEvent[] = [];
    const heldUpdates: Uint8Array[] = [];
    const websocket = provider.configuration.websocketProvider;
    const send = websocket.send.bind(websocket);
    vi.spyOn(websocket, 'send').mockImplementation((data: unknown) => {
      if (!(data instanceof Uint8Array)) throw new Error('Expected binary fallback');
      const addressLength = data[0];
      if (addressLength === undefined || addressLength >= 128)
        throw new Error('Expected short test document address');
      if (data[addressLength + 1] === 0 && data[addressLength + 2] === 2) heldUpdates.push(data);
      else send(data);
    });
    const receive = provider.onMessage.bind(provider);
    vi.spyOn(provider, 'onMessage').mockImplementation((event) => {
      const bytes = new Uint8Array(event.data);
      const addressLength = bytes[0];
      if (addressLength === undefined || addressLength >= 128)
        throw new Error('Expected short test document address');
      if (bytes[addressLength + 1] === 8) acks.push(event);
      else receive(event);
    });
    provider.configuration.websocketProvider.lastMessageReceived = Date.now() - 15_000;
    liveness.tick();
    expect(connection.hasUnsyncedChanges).toBe(true);
    await pollUntil(() => acks.length === 1, 5_000);
    connection.transactSource((source) => source.insert(source.length, '\nLocal write\n'));
    expect(heldUpdates).toHaveLength(1);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n');
    expect(provider.unsyncedChanges).toBe(2);
    liveness.tick();
    expect(provider.unsyncedChanges).toBe(2);
    const probeAck = acks[0];
    if (!probeAck) throw new Error('Expected probe acknowledgement');
    receive(probeAck);
    expect(provider.unsyncedChanges).toBe(1);
    expect(connection.hasUnsyncedChanges).toBe(true);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n');
    for (const update of heldUpdates) send(update);
    await pollUntil(() => acks.length === 2, 5_000);
    const writeAck = acks[1];
    if (!writeAck) throw new Error('Expected write acknowledgement');
    receive(writeAck);
    await connection.waitForIdle(5_000);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n\nLocal write\n');
  } finally {
    connection.destroy();
  }
});

test('an unanswered fallback still reconnects a broken socket and sends later writes', async () => {
  const liveness = createDaemonLiveness();
  const tracked = vi.spyOn(liveness, 'track');
  const sockets: WebSocket[] = [];
  class Socket extends WebSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const documentPath = await seedDoc();
  const connection = await bindGuardedDoc({
    serverUrl: server.baseUrl,
    documentPath,
    path: documentPath,
    liveness,
    transport: { fetch, WebSocketPolyfill: Socket },
  });
  const provider = tracked.mock.calls[0]?.[0];
  if (!provider) throw new Error('Expected the daemon provider');
  try {
    await connection.waitForIdle(5_000);
    const socket = sockets[0];
    if (!socket) throw new Error('Expected socket');
    vi.spyOn(socket, 'send').mockImplementation(() => {});
    provider.configuration.websocketProvider.lastMessageReceived = Date.now() - 15_000;
    liveness.tick();
    expect(connection.hasUnsyncedChanges).toBe(true);
    await pollUntil(() => sockets.length === 2, 40_000);
    await connection.waitForIdle(10_000);
    connection.transactSource((source) => source.insert(source.length, '\nRecovered\n'));
    await connection.waitForIdle(5_000);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n\nRecovered\n');
  } finally {
    connection.destroy();
  }
}, 70_000);
