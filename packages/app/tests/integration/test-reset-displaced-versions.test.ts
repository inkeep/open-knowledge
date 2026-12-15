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
  const docName = `reset-${crypto.randomUUID().slice(0, 8)}`;
  const file = join(server.contentDir, `${docName}.md`);
  expect((await createPageRequest(server.port, { path: `${docName}.md` })).ok).toBe(true);
  await agentWriteMd(server.port, SEED, { docName, position: 'replace' });
  await pollUntil(() => readFileSync(file, 'utf-8') === SEED, 10_000, 25, 'the seed on disk');

  const reset = await fetch(
    `http://127.0.0.1:${server.port}/api/test-reset?docName=${encodeURIComponent(docName)}`,
    { method: 'POST' },
  );
  expect(reset.status).toBe(200);
  if (server.localBrain === undefined) throw new Error('booted without a folder projection');
  await server.localBrain.files.reconcile();

  expect(readFileSync(file, 'utf-8')).toBe('');
  const client: TestClient = await createTestClient(server.port, docName);
  cleanups.push(() => client.cleanup());
  await pollUntil(() => client.ytext.toString() === '', 10_000, 25, 'the emptied page');
});
