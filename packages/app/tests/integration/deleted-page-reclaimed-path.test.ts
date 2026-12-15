import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import {
  agentWriteMd,
  awaitFileWatcherIndexed,
  cliFetch,
  createPublicationHold,
  createTestServer,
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

async function post(s: TestServer, path: string, body: unknown): Promise<number> {
  const res = await cliFetch(`http://127.0.0.1:${s.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  await res.body?.cancel();
  return res.status;
}

async function pageNames(s: TestServer): Promise<string[]> {
  return (await readBrainListing(s.port)).items.map((entry) => entry.docName);
}

test('a file re-created outside at the path of a page renamed and deleted before either reached disk stays a page', async () => {
  const s = await createTestServer({ ...publication.options });
  server = s;
  const prefix = `reclaimed-${randomUUID()}`;
  const original = `${prefix}-a`;
  const renamed = `${prefix}-b`;
  const text = '# Kept by the page that owns it now\n';
  const originalFile = join(s.contentDir, `${original}.md`);
  const renamedFile = join(s.contentDir, `${renamed}.md`);
  await agentWriteMd(s.port, text, { docName: original, position: 'replace' });
  await pollUntil(
    () => existsSync(originalFile) && readFileSync(originalFile, 'utf-8') === text,
    10_000,
    25,
    'the seeded page to reach disk',
  );

  publication.hold(`${renamed}.md`);
  expect(
    await post(s, '/api/rename-path', {
      kind: 'file',
      fromPath: `${original}.md`,
      toPath: `${renamed}.md`,
    }),
  ).toBe(200);
  expect(await post(s, '/api/delete-path', { kind: 'file', path: `${renamed}.md` })).toBe(200);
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
