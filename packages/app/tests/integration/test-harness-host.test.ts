import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  agentWriteMdRequest,
  cliFetch,
  createDocument,
  createInspectableServer,
  createPublicationHold,
  createRestartableServer,
  createTestClient,
  createTestServer,
  fetchDocumentContent,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

async function documentContent(port: number, path: string): Promise<string | undefined> {
  const response = await fetchDocumentContent(port, path);
  if (!response.ok) return undefined;
  return ((await response.json()) as { content: string }).content;
}

describe('the integration harness boots the store-backed host', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function boot(contentDir?: string): Promise<TestServer> {
    const server = await createTestServer(contentDir === undefined ? {} : { contentDir });
    cleanups.push(() => server.cleanup());
    return server;
  }

  async function bootOutcome<T>(
    booting: Promise<T>,
    release: (booted: T) => Promise<void>,
  ): Promise<unknown> {
    return booting.then(
      async (booted) => {
        await release(booted);
        return booted;
      },
      (error: unknown) => error,
    );
  }

  test('boots on a content dir a test passes in, and leaves nothing behind it', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-harness-provided-')));
    cleanups.push(async () => rmSync(contentDir, { recursive: true, force: true }));
    writeFileSync(join(contentDir, 'given.md'), '# Given\n', 'utf-8');
    const server = await boot(contentDir);
    expect(server.contentDir).toBe(contentDir);
    expect(await documentContent(server.port, 'test-doc.md')).toBeUndefined();
    expect(existsSync(join(contentDir, LOCAL_HOST_SANDBOX_MARKER))).toBe(true);
    await server.cleanup();
    expect(existsSync(contentDir)).toBe(false);
  });

  test('the default page is already on disk when its publication is held', async () => {
    const publication = createPublicationHold();
    publication.hold('test-doc.md');
    try {
      const server = await createTestServer(publication.options);
      cleanups.push(() => server.cleanup());
      const disk = () => readFileSync(join(server.contentDir, 'test-doc.md'), 'utf8');
      expect(disk()).toBe('');
      await agentWriteMd(server, 'Held change\n', {
        documentPath: 'test-doc.md',
        position: 'replace',
      });
      expect(await documentContent(server.port, 'test-doc.md')).toBe('Held change\n');
      expect(disk()).toBe('');
      publication.release();
      await server.settleLocalFiles();
      expect(disk()).toBe('Held change\n');
    } finally {
      publication.release();
    }
  });

  test('creates a document once and accepts a repeat create', async () => {
    const server = await boot();
    expect(readFileSync(join(server.contentDir, 'test-doc.md'), 'utf8')).toBe('');
    const documentPath = `harness-${crypto.randomUUID()}.md`;
    await createDocument(server.port, documentPath);
    await createDocument(server.port, documentPath);
    await pollUntil(() => existsSync(join(server.contentDir, documentPath)), 10_000, 50);
    expect(readFileSync(join(server.contentDir, documentPath), 'utf-8')).toBe('');
  });

  test('sends an agent write whose unset options are dropped to the write route', async () => {
    const server = await boot();
    const documentPath = `harness-${crypto.randomUUID()}.md`;
    const response = await agentWriteMdRequest(server, {
      markdown: 'Written by the harness.\n',
      documentPath,
      position: 'replace',
      agentId: undefined,
      agentName: undefined,
      extension: undefined,
    });
    expect(response.status).toBe(200);
    const { document } = (await response.json()) as { document: { id: string; path: string } };
    expect(document.path).toBe(documentPath);
    expect(new URL(response.url).pathname).toBe(
      `/v1/brains/local/documents/${encodeURIComponent(document.id)}/content/write`,
    );
  });

  test('refuses an agent write field the store-backed host cannot carry', async () => {
    const server = await boot();
    expect(() => agentWriteMdRequest(server, { markdown: 'x', summary: 'why' })).toThrow(
      'agentWriteMdRequest cannot send summary',
    );
  });

  test('names an agent id the store-backed host cannot take instead of deferring it to a port task', async () => {
    const server = await boot();
    expect(() => agentWriteMdRequest(server, { markdown: 'x', agentId: 'not an id!' })).toThrow(
      '"not an id!"',
    );
    expect(() => agentWriteMdRequest(server, { markdown: 'x', agentName: 'Reset probe' })).toThrow(
      '"Reset probe"',
    );
  });

  test('forwards the collaboration debounce to the host', async () => {
    const held = await createTestServer({ debounce: 60_000, maxDebounce: 90_000 });
    cleanups.push(() => held.cleanup());
    expect(held.hocuspocus.configuration).toMatchObject({
      debounce: 60_000,
      maxDebounce: 90_000,
    });
    const zero = await createTestServer({ debounce: 0, maxDebounce: 0 });
    cleanups.push(() => zero.cleanup());
    expect(zero.hocuspocus.configuration).toMatchObject({ debounce: 0, maxDebounce: 0 });
    const inspectable = await createInspectableServer({ debounce: 45_000 });
    cleanups.push(() => inspectable.shutdown());
    expect(inspectable.hocuspocus.configuration.debounce).toBe(45_000);
  });

  test('boots with the keepalive grace option set and a brain dir that is or holds the content dir, and refuses one that does not', async () => {
    const booted = await createTestServer({ keepaliveGraceMs: 150 });
    await booted.cleanup();
    const provided = () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-harness-provided-')));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      return dir;
    };
    const contentDir = provided();
    const sameDir = await createTestServer({ contentDir, projectDir: contentDir });
    await sameDir.cleanup();
    const holder = provided();
    const heldContentDir = join(holder, 'content');
    mkdirSync(heldContentDir);
    const holding = await createTestServer({ contentDir: heldContentDir, projectDir: holder });
    const serverLock = (dir: string) => existsSync(join(brainLockDir(dir), 'server.lock'));
    const brainState = { holder: serverLock(holder), content: serverLock(heldContentDir) };
    await holding.cleanup();
    expect(brainState).toEqual({ holder: true, content: false });
    const otherContentDir = provided();
    const unrelated = provided();
    for (const refused of [
      { projectDir: unrelated },
      { contentDir: otherContentDir, projectDir: unrelated },
    ]) {
      const refusal = await bootOutcome(createTestServer(refused), (server) => server.cleanup());
      expect(refusal, JSON.stringify(refused)).toBeInstanceOf(Error);
      expect(String(refusal)).toContain('must be the content dir or a folder that holds it');
    }
  });

  test('boots the inspectable rig on the host and restarts it on the same content', async () => {
    let inspectable = await createInspectableServer();
    cleanups.push(() => inspectable.shutdown());
    const documentPath = `harness-${crypto.randomUUID()}.md`;
    await agentWriteMd(inspectable.port, 'Kept across the restart.\n', { documentPath });
    const { port, contentDir } = inspectable;
    inspectable = await inspectable.gracefulRestartOnSamePort();
    expect([inspectable.port, inspectable.contentDir]).toEqual([port, contentDir]);
    expect(await documentContent(port, documentPath)).toBe('Kept across the restart.\n');
    await inspectable.shutdown();
    expect(existsSync(contentDir)).toBe(false);
  });

  test('boots the restartable rig on the host in its own process, and restarts it after a kill on the same content', async () => {
    let restartable = await createRestartableServer();
    cleanups.push(() => restartable.shutdown());
    expect(restartable.pid).not.toBe(process.pid);
    expect(readFileSync(join(restartable.contentDir, 'test-doc.md'), 'utf8')).toBe('');
    expect(await documentContent(restartable.port, 'test-doc.md')).toBe('');
    const documentPath = `harness-${crypto.randomUUID()}.md`;
    await agentWriteMd(restartable.port, 'Kept across the kill.\n', { documentPath });
    const { port, contentDir, serverInstanceId } = restartable;
    restartable = await restartable.killAndRestartOnSamePort({ downtimeMs: 0 });
    expect([restartable.port, restartable.contentDir]).toEqual([port, contentDir]);
    expect(restartable.serverInstanceId).not.toBe(serverInstanceId);
    expect(await documentContent(port, documentPath)).toBe('Kept across the kill.\n');
    await restartable.shutdown();
    expect(existsSync(contentDir)).toBe(false);
  });

  test('syncs a client edit to the server document and to disk', async () => {
    const server = await boot();
    const documentPath = `harness-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath);
    cleanups.push(() => client.cleanup());
    client.ytext.insert(0, 'Typed through the harness.\n');
    await pollUntil(
      () =>
        server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ===
        'Typed through the harness.\n',
      10_000,
      50,
    );
    await pollUntil(
      () => {
        const file = join(server.contentDir, documentPath);
        return (
          existsSync(file) && readFileSync(file, 'utf-8').includes('Typed through the harness.')
        );
      },
      15_000,
      50,
    );
    expect(readFileSync(join(server.contentDir, documentPath), 'utf-8')).toContain(
      'Typed through the harness.',
    );
    await server.settleLocalFiles();
    expect(await server.readMirroredHead(documentPath)).toContain('Typed through the harness.');
    const afterCheckpoint = `after-checkpoint-${crypto.randomUUID()}`;
    client.doc.transact(() => {
      client.ytext.insert(client.ytext.length, `\n${afterCheckpoint}\n`);
    });
    await pollUntil(
      () =>
        server.hocuspocus.documents
          .get(documentPath)
          ?.getText('source')
          .toString()
          .includes(afterCheckpoint) === true,
    );
    await server.settleLocalFiles();
    expect(await server.readMirroredHead(documentPath)).toContain(afterCheckpoint);
  });

  test('test-reset empties the named document', async () => {
    const server = await boot();
    writeFileSync(join(server.contentDir, 'test-doc.md'), '# Before\n', 'utf-8');
    const response = await cliFetch(`${server.baseUrl}/api/test-reset?documentPath=test-doc.md`, {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(readFileSync(join(server.contentDir, 'test-doc.md'), 'utf-8')).toBe('');
  });
});
