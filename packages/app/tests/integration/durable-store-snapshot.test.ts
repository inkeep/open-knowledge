import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { getMetrics } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import {
  agentWriteMd,
  createTestClient,
  createTestServer,
  pollUntil,
  readTestDoc,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;
let client: TestClient | undefined;
let contentDir: string | undefined;

afterEach(async () => {
  await client?.cleanup();
  client = undefined;
  await server?.cleanup();
  server = undefined;
  if (contentDir) rmSync(contentDir, { recursive: true, force: true });
  contentDir = undefined;
});

test('after a restart, the version an acknowledged HTTP save displaced is still taken as an older copy', async () => {
  server = await createTestServer({ keepContentDir: true, debounce: 50, maxDebounce: 200 });
  contentDir = server.contentDir;
  const documentPath = 'durable-store.md';
  const file = join(contentDir, documentPath);
  await agentWriteMd(server.port, 'original body\n', { documentPath, position: 'replace' });
  const original = readTestDoc(contentDir, documentPath);
  expect(original).toBe('original body\n');

  await agentWriteMd(server.port, 'acknowledged addition\n', { documentPath, position: 'append' });

  const acknowledged = readTestDoc(contentDir, documentPath);
  expect(acknowledged).toContain('acknowledged addition');
  await server.cleanup();
  server = undefined;
  const restarted = await createTestServer({ contentDir, keepContentDir: true });
  server = restarted;
  expect(readTestDoc(contentDir, documentPath)).toBe(acknowledged);
  const reader = await createTestClient(restarted.port, documentPath);
  client = reader;
  await pollUntil(
    () => reader.ytext.toString() === acknowledged,
    5_000,
    25,
    'the restarted server to load the acknowledged text',
  );

  const olderCopiesBefore = getMetrics().staleExternalWriteRefused;
  writeFileSync(file, original, 'utf-8');

  await recheckLocalFiles(restarted);
  await pollUntil(
    () => readFileSync(file, 'utf-8') === acknowledged,
    5_000,
    25,
    'the acknowledged text back on disk',
  );
  expect(reader.ytext.toString()).toBe(acknowledged);
  await pollUntil(
    () => getMetrics().staleExternalWriteRefused > olderCopiesBefore,
    5_000,
    25,
    'the older copy to be kept out',
  );
  const api = createLocalApiClient({ validation: 'except-outputs', origin: restarted.baseUrl });
  const { items: notices } = await api.docNotices.list({});
  expect(
    notices.filter((notice) => notice.kind === 'unknown' || notice.path === documentPath),
  ).toEqual([]);
});
