import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createPageRequest,
  createTestClient,
  createTestServer,
  fileActionsAt,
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

async function watcherCreateCount(documentPath: string): Promise<number> {
  return watcherDispatchCount('create', documentPath);
}

async function seedFile(documentPath: string, content: string): Promise<string> {
  const path = join(server.contentDir, documentPath);
  if (!existsSync(dirname(path))) {
    const folder = dirname(documentPath);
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
    async () => (await watcherCreateCount(documentPath)) > 0,
    undefined,
    undefined,
    `the native watcher create dispatch for seeded ${documentPath}`,
  );
  return path;
}

async function moveLoadedDocument(documentPath: string): Promise<string> {
  const originalPath = await seedFile(documentPath, ORIGINAL);
  const destinationPath = join(server.contentDir, `moved-${randomUUID()}.md`);
  const client = await createTestClient(server.port, documentPath, { resetOnCleanup: false });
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
      `the client close and renamed lifecycle after the external move of ${documentPath}`,
    );
    expect(existsSync(originalPath)).toBe(false);
    expect(readFileSync(destinationPath, 'utf-8')).toBe(ORIGINAL);
  } finally {
    await client.cleanup();
  }
  return destinationPath;
}

async function assertAdmission(
  documentPath: string,
  content: string,
  destinationPath: string,
): Promise<void> {
  expect(readFileSync(join(server.contentDir, documentPath), 'utf-8')).toBe(content);
  const response = await cliFetch(
    brainApiUrl(server.baseUrl, 'documents/content', { path: documentPath }),
    { headers: { [CONNECTION_TYPE_HEADER]: 'cli' } },
  );
  expect(response.status).toBe(200);
  const document = DocumentContentSchema.parse(await response.json());
  expect({
    path: document.document.path,
    content: document.content,
    movedDisk: readFileSync(destinationPath, 'utf-8'),
  }).toEqual({ path: documentPath, content, movedDisk: ORIGINAL });
}

test('empty page creation exposes the new content and active lifecycle at a moved path', async () => {
  const documentPath = `page-${randomUUID()}.md`;
  const destinationPath = await moveLoadedDocument(documentPath);
  const response = await createPageRequest(server.baseUrl, { path: documentPath });
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ document: { path: documentPath } });
  await assertAdmission(documentPath, '', destinationPath);
});

test('file duplication exposes copied content and active lifecycle at its reused path', async () => {
  const stem = `source-${randomUUID()}`;
  const source = `${stem}.md`;
  await seedFile(source, COPIED);
  const documentPath = `${stem} copy.md`;
  const destinationPath = await moveLoadedDocument(documentPath);
  const copied = await fileActionsAt(server).duplicate({ kind: 'file', path: source });
  expect(copied).toMatchObject({ status: 201, body: { path: documentPath } });
  await assertAdmission(documentPath, COPIED, destinationPath);
});

test('native recreation exposes its new content and active lifecycle after watcher admission', async () => {
  const documentPath = `native-${randomUUID()}.md`;
  const destinationPath = await moveLoadedDocument(documentPath);
  const seedCreateCount = await watcherCreateCount(documentPath);
  const content = '# Recreated externally\n\nContent from the new file.\n';
  writeFileSync(join(server.contentDir, documentPath), content, {
    encoding: 'utf-8',
    flag: 'wx',
  });
  await pollUntil(
    async () => (await watcherCreateCount(documentPath)) > seedCreateCount,
    undefined,
    undefined,
    `the native watcher create dispatch for recreated ${documentPath}`,
  );
  await assertAdmission(documentPath, content, destinationPath);
});
