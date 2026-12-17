import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  createTestClient,
  createTestServer,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness';

const SEED = '# Doc\n\noriginal\n';

let server: TestServer | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.cleanup();
  await server?.cleanup();
  server = undefined;
});

interface Rig {
  server: TestServer;
  documentPath: string;
  file: string;
  client: TestClient;
}

async function openSeededDocument(
  options: { debounce?: number; maxDebounce?: number } = {},
): Promise<Rig> {
  server = await createTestServer({
    debounce: options.debounce ?? 50,
    maxDebounce: options.maxDebounce ?? 200,
  });
  const documentPath = `freshness-${randomUUID()}.md`;
  const file = join(server.contentDir, documentPath);
  await agentWriteMd(server.port, SEED, { documentPath, position: 'replace' });
  await pollUntil(
    () => existsSync(file) && readFileSync(file, 'utf-8') === SEED,
    5_000,
    25,
    'the seed write to reach disk',
  );
  const client = await createTestClient(server.port, documentPath);
  clients.push(client);
  await pollUntil(() => client.ytext.toString() === SEED, 5_000, 25, 'the client to load the seed');
  return { server, documentPath, file, client };
}

async function refresh(port: number, documentPaths: string[]): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/local/documents/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: documentPaths }),
  });
}

describe('freshness through the server', () => {
  test('a client that reconnects to an open document gets the outside change made while it was away', async () => {
    const rig = await openSeededDocument();
    const away = await createTestClient(rig.server.port, rig.documentPath);
    clients.push(away);
    await pollUntil(() => away.ytext.toString() === SEED, 5_000, 25, 'the second client to load');

    let disconnected = false;
    away.provider.on('disconnect', () => {
      disconnected = true;
    });
    away.provider.disconnect();
    await pollUntil(() => disconnected, 5_000, 25, 'the second client to disconnect');

    const changed = '# Doc\n\nchanged while the client was away\n';
    writeFileSync(rig.file, changed);
    let resynced = false;
    away.provider.on('synced', () => {
      resynced = true;
    });
    await away.provider.connect();
    await pollUntil(() => resynced, 10_000, 25, 'the second client to sync again');

    await pollUntil(
      () => away.ytext.toString() === changed,
      5_000,
      25,
      'the reconnect re-read to apply the outside change',
    );
    expect(rig.client.ytext.toString()).toBe(changed);
  });

  test('the refresh route skips the system document and names outside the content tree', async () => {
    const rig = await openSeededDocument();
    const response = await refresh(rig.server.port, ['__system__', '../outside', 'not-there']);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ found: 0 });
  });

  test('the refresh route refuses an empty list', async () => {
    const rig = await openSeededDocument();
    const response = await refresh(rig.server.port, []);
    expect(response.status).toBe(400);
  });
});
