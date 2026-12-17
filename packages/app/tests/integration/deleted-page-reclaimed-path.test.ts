import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import {
  agentWriteMd,
  awaitFileWatcherIndexed,
  createPublicationHold,
  createTestServer,
  deletePageRequest,
  movePathRequest,
  pollUntil,
  recheckLocalFiles,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;
const publication = createPublicationHold();

afterEach(async () => {
  publication.release();
  await server?.cleanup();
  server = undefined;
});

async function pageNames(s: TestServer): Promise<string[]> {
  return (await readBrainListing(s.port)).items.map((entry) => entry.documentPath);
}

test('a file re-created outside at the path of a page renamed and deleted before either reached disk stays a page', async () => {
  const s = await createTestServer({ ...publication.options });
  server = s;
  const prefix = `reclaimed-${randomUUID()}`;
  const original = `${prefix}-a.md`;
  const renamed = `${prefix}-b.md`;
  const text = '# Kept by the page that owns it now\n';
  const originalFile = join(s.contentDir, original);
  const renamedFile = join(s.contentDir, renamed);
  await agentWriteMd(s.port, text, { documentPath: original, position: 'replace' });
  await pollUntil(
    () => existsSync(originalFile) && readFileSync(originalFile, 'utf-8') === text,
    10_000,
    25,
    'the seeded page to reach disk',
  );

  publication.hold(renamed);
  expect(
    (
      await movePathRequest(s, {
        kind: 'file',
        fromPath: original,
        toPath: renamed,
      })
    ).status,
  ).toBe(200);
  expect((await deletePageRequest(s, renamed)).status).toBe(200);
  writeFileSync(renamedFile, text);
  await recheckLocalFiles(s);
  await awaitFileWatcherIndexed(s, renamed);

  publication.release();
  await recheckLocalFiles(s);
  await recheckLocalFiles(s);

  expect(readFileSync(renamedFile, 'utf-8')).toBe(text);
  expect(existsSync(originalFile)).toBe(false);
  const names = await pageNames(s);
  expect(names).toContain(renamed);
  expect(names).not.toContain(original);
});
