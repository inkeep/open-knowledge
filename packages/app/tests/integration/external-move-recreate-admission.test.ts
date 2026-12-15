import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DocumentContentSchema, DuplicatePathSuccessSchema } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createPageRequest,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from './test-harness';

const ORIGINAL = '# Former occupant\n\nContent before the move.\n';
const COPIED = '# Copied source\n\nContent from the source.\n';

let server: TestServer;

beforeEach(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterEach(async () => {
  await server.cleanup();
});

function localApi() {
  return createLocalApiClient({ validation: 'except-outputs', origin: server.baseUrl });
}

async function watcherDispatchCount(event: string, pathSuffix: string): Promise<number> {
  const { decisions } = await localApi().metrics.watcherDecisions.get();
  return decisions.filter(
    (decision) =>
      decision.decision === 'dispatched' &&
      decision.event === event &&
      decision['doc.name'].endsWith(`/${pathSuffix}`),
  ).length;
}

async function watcherCreateCount(docName: string): Promise<number> {
  return watcherDispatchCount('create', `${docName}.md`);
}

async function seedFile(docName: string, content: string): Promise<string> {
  const path = join(server.contentDir, `${docName}.md`);
  if (!existsSync(dirname(path))) {
    const folder = dirname(docName);
    mkdirSync(dirname(path));
    await pollUntil(
      async () => (await watcherDispatchCount('folder-create', folder)) > 0,
      undefined,
      undefined,
      `the native watcher folder-create dispatch for seeded ${folder}`,
    );
  }
  writeFileSync(path, content, { encoding: 'utf-8', flag: 'wx' });
  await pollUntil(
    async () => (await watcherCreateCount(docName)) > 0,
    undefined,
    undefined,
    `the native watcher create dispatch for seeded ${docName}`,
  );
  return path;
}

async function moveLoadedDocument(docName: string): Promise<string> {
  const originalPath = await seedFile(docName, ORIGINAL);
  const destinationPath = join(server.contentDir, `moved-${randomUUID()}.md`);
  const client = await createTestClient(server.port, docName, { resetOnCleanup: false });
  try {
    expect(client.ytext.toString()).toBe(ORIGINAL);
    let closed = false;
    client.provider.on('close', () => {
      closed = true;
    });
    renameSync(originalPath, destinationPath);
    await pollUntil(
      () => closed && client.doc.getMap('lifecycle').get('status') === 'renamed',
      undefined,
      undefined,
      `the client close and renamed lifecycle after the external move of ${docName}`,
    );
    expect(existsSync(originalPath)).toBe(false);
    expect(readFileSync(destinationPath, 'utf-8')).toBe(ORIGINAL);
  } finally {
    await client.cleanup();
  }
  return destinationPath;
}

async function assertAdmission(
  docName: string,
  content: string,
  destinationPath: string,
): Promise<void> {
  expect(readFileSync(join(server.contentDir, `${docName}.md`), 'utf-8')).toBe(content);
  const response = await cliFetch(
    brainApiUrl(server.baseUrl, 'documents/content', { path: `${docName}.md` }),
    { headers: { [CONNECTION_TYPE_HEADER]: 'cli' } },
  );
  expect(response.status).toBe(200);
  const document = DocumentContentSchema.parse(await response.json());
  expect({
    path: document.document.path,
    content: document.content,
    movedDisk: readFileSync(destinationPath, 'utf-8'),
  }).toEqual({ path: `${docName}.md`, content, movedDisk: ORIGINAL });
}

test('empty page creation exposes the new content and active lifecycle at a moved path', async () => {
  const docName = `page-${randomUUID()}`;
  const destinationPath = await moveLoadedDocument(docName);
  const response = await createPageRequest(server.baseUrl, { path: `${docName}.md` });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ document: { path: `${docName}.md` } });
  await assertAdmission(docName, '', destinationPath);
});

test('file duplication exposes copied content and active lifecycle at its reused path', async () => {
  const source = `source-${randomUUID()}`;
  await seedFile(source, COPIED);
  const docName = `${source} copy`;
  const destinationPath = await moveLoadedDocument(docName);
  const response = await cliFetch(`${server.baseUrl}/api/duplicate-path`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'file', path: `${source}.md` }),
  });
  expect(response.status).toBe(200);
  const duplicate = DuplicatePathSuccessSchema.parse(await response.json());
  expect(duplicate.path.slice(source.length)).toBe(' copy');
  expect(duplicate).toEqual({
    kind: 'file',
    path: duplicate.path,
    duplicatedDocNames: [duplicate.path],
  });
  await assertAdmission(duplicate.path, COPIED, destinationPath);
});

test('native recreation exposes its new content and active lifecycle after watcher admission', async () => {
  const docName = `native-${randomUUID()}`;
  const destinationPath = await moveLoadedDocument(docName);
  const seedCreateCount = await watcherCreateCount(docName);
  const content = '# Recreated externally\n\nContent from the new file.\n';
  writeFileSync(join(server.contentDir, `${docName}.md`), content, {
    encoding: 'utf-8',
    flag: 'wx',
  });
  await pollUntil(
    async () => (await watcherCreateCount(docName)) > seedCreateCount,
    undefined,
    undefined,
    `the native watcher create dispatch for recreated ${docName}`,
  );
  await assertAdmission(docName, content, destinationPath);
});
