import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness';

const BODY = '# Plan\n\nRow the open editor shows.\n';

const DOC_NAMES = ['plan.md', 'notes.md'] as const;
const INDEX_TIMEOUT_MS = 15_000;

const cleanups: Array<() => Promise<void>> = [];
let server: TestServer;

beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ok-disk-removal-status-'));
  for (const documentPath of DOC_NAMES) writeFileSync(join(dir, documentPath), BODY, 'utf-8');
  server = await createTestServer({ contentDir: dir });
  cleanups.push(() => server.cleanup());
  await Promise.all(
    DOC_NAMES.map((documentPath) =>
      awaitFileWatcherIndexed(server, documentPath, INDEX_TIMEOUT_MS),
    ),
  );
}, HARNESS_BOOT_TIMEOUT_MS + INDEX_TIMEOUT_MS);

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 60_000);

async function openFromDisk(documentPath: (typeof DOC_NAMES)[number]): Promise<TestClient> {
  const client = await createTestClient(server.port, documentPath, {
    skipInvariantWatcher: true,
    resetOnCleanup: false,
  });
  cleanups.push(() => client.cleanup());
  await pollUntil(() => client.ytext.toString() === BODY, 10_000, 50, `${documentPath} to open`);
  return client;
}

test('an open page renamed on disk tells its editor the new name', async () => {
  const client = await openFromDisk('plan.md');
  renameSync(join(server.contentDir, 'plan.md'), join(server.contentDir, 'plan-moved.md'));
  await pollUntil(
    () =>
      client.doc.getMap('lifecycle').get('status') === 'renamed' &&
      client.doc.getMap('lifecycle').get('newPath') !== undefined,
    15_000,
    100,
    'the renamed status and new name on the open editor',
  );
  expect(client.doc.getMap('lifecycle').get('newPath')).toBe('plan-moved.md');
});

test('an open page deleted on disk tells its editor it was deleted', async () => {
  const client = await openFromDisk('notes.md');
  rmSync(join(server.contentDir, 'notes.md'));
  await pollUntil(
    () => client.doc.getMap('lifecycle').get('status') === 'deleted-upstream',
    15_000,
    100,
    'the deleted status on the open editor',
  );
  expect(client.doc.getMap('lifecycle').get('newPath')).toBeUndefined();
});
