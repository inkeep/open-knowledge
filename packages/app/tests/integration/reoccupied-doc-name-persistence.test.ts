import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { isDocumentListed } from '../brain-listing.test-helper';
import { post } from './rename-rebinding.test-helper.ts';
import {
  agentPatchRequest,
  awaitFileWatcherIndexed,
  createPageRequest,
  createTestClient,
  createTestServer,
  expectAuthRejection,
  fetchDocumentContent,
  movePathRequest,
  pollUntil,
  readTestDoc,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

const BODY = [
  '# Index',
  '',
  '| Name | Note |',
  '| --- | --- |',
  '| alpha | one |',
  '| omega | two |',
  '',
].join('\n');

const RECREATED_BODY = [
  '# Index',
  '',
  '| Name | Note |',
  '| --- | --- |',
  '| recreated | new |',
  '| omega | two |',
  '',
].join('\n');

let server: TestServer | undefined;
const clients: TestClient[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (clients.length > 0)
    await clients
      .pop()
      ?.cleanup()
      .catch(() => {});
  await server?.cleanup().catch(() => {});
  server = undefined;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startWithOpenDoc(
  docName: string,
  otherDocs: Record<string, string> = {},
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'ok-reoccupied-name-'));
  writeFileSync(join(dir, docName), BODY, 'utf-8');
  for (const [name, body] of Object.entries(otherDocs)) {
    writeFileSync(join(dir, name), body, 'utf-8');
  }
  const started = await createTestServer({ contentDir: dir });
  await awaitFileWatcherIndexed(started, docName);
  const client = await createTestClient(started.port, docName, { skipInvariantWatcher: true });
  clients.push(client);
  await pollUntil(() => client.ytext.toString().includes('| omega |'), 15_000);
  return started;
}

function diskPath(docName: string): string {
  if (!server) throw new Error('server not started');
  return join(server.contentDir, docName);
}

async function servedContent(docName: string): Promise<string | undefined> {
  if (!server) throw new Error('server not started');
  const res = await fetchDocumentContent(server.port, docName);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`reading ${docName} failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { content: string }).content;
}

async function renameAwayOnDisk(docName: string, movedTo: string): Promise<void> {
  if (!server) throw new Error('server not started');
  const { port } = server;
  renameSync(diskPath(docName), diskPath(movedTo));
  await pollUntil(
    async () => (await isDocumentListed(port, movedTo)) && !(await isDocumentListed(port, docName)),
    30_000,
    100,
    'the rename to reach the listing',
  );
  expect(await expectAuthRejection(port, docName)).toEqual({
    kind: 'rename-redirect',
    payload: movedTo,
  });
}

async function expectOnDisk(contentDir: string, docName: string, text: string): Promise<void> {
  await pollUntil(
    () => readTestDoc(contentDir, docName).includes(text),
    30_000,
    100,
    `${docName} on disk to contain ${JSON.stringify(text)}`,
  );
}

function writeAsAgent(port: number, docName: string, markdown: string) {
  return post(port, '/api/agent-write-md', {
    docName,
    markdown,
    position: 'replace',
    agentId: 'reoccupied-name-test',
  });
}

function insertRowBeforeOmega(port: number, docName: string, row: string) {
  return agentPatchRequest(port, {
    docName,
    find: '| omega |',
    replace: `${row}\n| omega |`,
    agentId: 'reoccupied-name-test',
  });
}

describe('a document name re-occupied after an on-disk rename keeps persisting edits', () => {
  test('a file re-created on disk replaces the frozen content and takes agent edits (PRD-9321)', async () => {
    server = await startWithOpenDoc('Index.md');

    await renameAwayOnDisk('Index.md', 'Index-backup.md');
    writeFileSync(diskPath('Index.md'), RECREATED_BODY, 'utf-8');
    await pollUntil(
      async () => (await servedContent('Index.md')) === RECREATED_BODY,
      30_000,
      100,
      'the re-created file to replace the frozen content',
    );

    const edit = await insertRowBeforeOmega(server.port, 'Index.md', '| after-recreate | b |');
    expect(edit.status).toBe(200);
    await expectOnDisk(server.contentDir, 'Index.md', '| after-recreate | b |');
    expect(readTestDoc(server.contentDir, 'Index.md')).toContain('| recreated | new |');
  }, 120_000);

  test('a page re-created through create-page starts from its new file and persists edits (PRD-9329)', async () => {
    server = await startWithOpenDoc('Post.md');

    await renameAwayOnDisk('Post.md', 'Post-moved.md');
    const created = await createPageRequest(server, { path: 'Post.md' });
    expect(created.status).toBeLessThan(300);
    expect(await servedContent('Post.md')).toBe('');

    const write = await writeAsAgent(server.port, 'Post.md', '# Typed after re-create\n');
    expect(write.status).toBe(200);
    await expectOnDisk(server.contentDir, 'Post.md', '# Typed after re-create');
  }, 120_000);

  test('a managed rename onto the frozen name takes over that name and persists edits', async () => {
    server = await startWithOpenDoc('Note.md', { 'Draft.md': RECREATED_BODY });

    await renameAwayOnDisk('Note.md', 'Note-moved.md');
    const renamed = await movePathRequest(server, {
      kind: 'file',
      fromPath: 'Draft.md',
      toPath: 'Note.md',
    });
    expect(renamed.status).toBe(200);
    await pollUntil(
      async () => (await servedContent('Note.md')) === RECREATED_BODY,
      15_000,
      100,
      'the renamed file to replace the frozen content',
    );

    const edit = await insertRowBeforeOmega(server.port, 'Note.md', '| after-managed-rename | c |');
    expect(edit.status).toBe(200);
    await expectOnDisk(server.contentDir, 'Note.md', '| after-managed-rename | c |');
  }, 120_000);

  test('an agent write to a renamed-away name that is still absent is refused with its new path', async () => {
    server = await startWithOpenDoc('Gone.md');

    await renameAwayOnDisk('Gone.md', 'Gone-moved.md');

    const write = await writeAsAgent(server.port, 'Gone.md', '# Written to the old name\n');
    expect(write.status).toBe(409);
    expect(write.body).toMatchObject({
      code: 'DOCUMENT_REMOVED',
      message: expect.stringContaining('re-read the document at Gone-moved.md'),
    });
    expect(readTestDoc(server.contentDir, 'Gone.md')).toBe('');
  }, 120_000);
});
