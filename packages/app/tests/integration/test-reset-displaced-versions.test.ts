import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  agentWriteMd,
  createInspectableServer,
  createPageRequest,
  createTestClient,
  type InspectableServer,
  pollUntil,
  type TestClient,
} from './test-harness';

const SEED = '## Target\n\nSeeded text.\n';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function bootWithFolderProjection(): Promise<InspectableServer> {
  const server = await createInspectableServer();
  cleanups.push(() => server.shutdown());
  return server;
}

test('a document reset empties a page whose empty first version the folder projection replaced', async () => {
  const server = await bootWithFolderProjection();
  const documentPath = `reset-${crypto.randomUUID().slice(0, 8)}.md`;
  const file = join(server.contentDir, documentPath);
  expect((await createPageRequest(server.port, { path: documentPath })).ok).toBe(true);
  await agentWriteMd(server.port, SEED, { documentPath, position: 'replace' });
  await pollUntil(() => readFileSync(file, 'utf-8') === SEED, 10_000, 25, 'the seed on disk');

  const reset = await fetch(
    `http://127.0.0.1:${server.port}/api/test-reset?documentPath=${encodeURIComponent(documentPath)}`,
    { method: 'POST' },
  );
  expect(reset.status).toBe(200);
  if (server.localBrain === undefined) throw new Error('booted without a folder projection');
  await server.localBrain.files.reconcile();

  expect(readFileSync(file, 'utf-8')).toBe('');
  const client: TestClient = await createTestClient(server.port, documentPath);
  cleanups.push(() => client.cleanup());
  await pollUntil(() => client.ytext.toString() === '', 10_000, 25, 'the emptied page');
});
