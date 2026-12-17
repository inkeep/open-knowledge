import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentPatch,
  agentWriteMd,
  agentWriteMdRequest,
  createTestClients,
  createTestServer,
  frontmatterPatchRequest,
  movePathRequest,
  pollUntil,
  readTestDoc,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

let server: TestServer | undefined;

afterEach(async () => {
  if (server) {
    await server.cleanup();
    server = undefined;
  }
});

async function renamePath(port: number, fromPath: string, toPath: string) {
  return movePathRequest(port, { kind: 'file', fromPath, toPath });
}

const APPEND_KEEPS_BOTH = 'write_document append: the native edit is NOT clobbered';
const UNFLUSHED_KEEPS_ALL =
  'concurrent un-flushed CRDT edit survives: the disk, CRDT and agent edits all land (agent write first)';
const OVERLAP_KEEPS_BOTH =
  'overlapping-block edit: the store-backed host keeps both versions and lands the agent write';

async function appendAfterOutOfBandEdit(): Promise<{
  res: Response;
  contentDir: string;
  documentPath: string;
}> {
  server = await createTestServer({ debounce: 50, maxDebounce: 200 });
  const { port, contentDir } = server;
  const documentPath = `reconcile-append-${randomUUID()}.md`;
  await agentWriteMd(port, '# V1 from agent\n\nbody-v1\n', { documentPath, position: 'replace' });
  await pollUntil(() => readTestDoc(contentDir, documentPath).includes('body-v1'));
  writeFileSync(
    join(contentDir, documentPath),
    '# V2 NATIVE OUT-OF-BAND EDIT\n\nbody-v2-native\n',
    'utf-8',
  );
  const res = await agentWriteMdRequest(port, {
    documentPath,
    markdown: 'appended-by-agent-still-on-v1\n',
    position: 'append',
  });
  return { res, contentDir, documentPath };
}

interface AgentAppendScene {
  readonly res: Response;
  readonly contentDir: string;
  readonly documentPath: string;
  readonly serverYtext: () => string;
}

function publicationBarrier() {
  let path: string | undefined;
  let held = 0;
  return {
    options: {
      holdPublication: (relPath: string) => {
        if (relPath !== path) return false;
        held++;
        return true;
      },
    },
    hold(documentPath: string) {
      path = documentPath;
      held = 0;
    },
    release() {
      path = undefined;
    },
    settle: recheckLocalFiles,
    expectHeld() {
      expect(held).toBeGreaterThan(0);
    },
  };
}

async function expectStoreReopens(server: TestServer, documentPath: string): Promise<void> {
  const settled = readTestDoc(server.contentDir, documentPath);
  await server.close();
  const reopened = await createTestServer({ contentDir: server.contentDir });
  let clients: TestClient[] = [];
  try {
    clients = await createTestClients(reopened.port, { count: 1, documentPath });
    await pollUntil(() => clients[0]?.ytext.toString() === settled);
    expect(readTestDoc(reopened.contentDir, documentPath)).toBe(settled);
  } finally {
    for (const client of clients) await client.cleanup();
    await reopened.cleanup();
  }
}

async function agentAppendOverClientAndDiskEdits(
  scene: {
    readonly prefix: string;
    readonly seed: string;
    readonly seedMark: string;
    readonly edit: (client: TestClient) => void;
    readonly editMark: string;
    readonly disk: string;
  },
  check: (scene: AgentAppendScene) => Promise<void>,
): Promise<void> {
  const barrier = publicationBarrier();
  server = await createTestServer({
    debounce: 300_000,
    maxDebounce: 600_000,
    ...barrier.options,
  });
  const { port, contentDir } = server;
  const documentPath = `${scene.prefix}-${randomUUID()}.md`;
  const filePath = join(contentDir, documentPath);
  writeFileSync(filePath, scene.seed, 'utf-8');
  let clients: TestClient[] = [];
  try {
    clients = await createTestClients(port, { count: 1, documentPath });
    const client = clients[0];
    if (!client) throw new Error('client setup failed');
    await pollUntil(() => client.ytext.toString().includes(scene.seedMark));
    barrier.hold(documentPath);
    client.doc.transact(() => scene.edit(client));
    const serverYtext = () =>
      server?.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
    await pollUntil(() => serverYtext().includes(scene.editMark));
    await barrier.settle(server);
    expect(readTestDoc(contentDir, documentPath)).not.toContain(scene.editMark);
    barrier.expectHeld();
    writeFileSync(filePath, scene.disk, 'utf-8');
    const res = await agentWriteMdRequest(port, {
      documentPath,
      markdown: 'agent-line\n',
      position: 'append',
    });
    barrier.release();
    await barrier.settle(server);
    await check({ res, contentDir, documentPath, serverYtext });
    for (const client of clients) await client.cleanup();
    clients = [];
    await expectStoreReopens(server, documentPath);
  } finally {
    barrier.release();
    for (const c of clients) {
      await c.cleanup();
    }
  }
}

const UNFLUSHED = {
  prefix: 'reconcile-concurrent',
  seed: '# Doc\n\nseed-body\n',
  seedMark: 'seed-body',
  edit: (client: TestClient) => client.ytext.insert(client.ytext.length, '\ncrdt-unflushed-line\n'),
  editMark: 'crdt-unflushed-line',
  disk: '# Doc\n\nseed-body\n\ndisk-oob-line\n',
};

const MARKER_BLOCK = '<<<<<<< HEAD\nseed-body\n=======\nother-side\n>>>>>>> theirs\n';
const MARKERS_DISCARDED =
  'conflict markers in a file outside a Git operation leave the document with the unflushed CRDT edit and the agent write, and raise no notice';

const MARKED = {
  ...UNFLUSHED,
  prefix: 'reconcile-markers',
  disk: `# Doc\n\n${MARKER_BLOCK}`,
};

const OVERLAPPING = {
  prefix: 'reconcile-conflict',
  seed: '# Doc\n\nshared-line\n',
  seedMark: 'shared-line',
  edit: (client: TestClient) => {
    const text = client.ytext.toString();
    client.ytext.insert(text.indexOf('shared-line') + 'shared-line'.length, ' crdt-version');
  },
  editMark: 'crdt-version',
  disk: '# Doc\n\nshared-line disk-version\n',
};

describe('PRD-6832 β L1: agent write reconciles a newer out-of-band disk edit', () => {
  test(APPEND_KEEPS_BOTH, async () => {
    const { res, contentDir, documentPath } = await appendAfterOutOfBandEdit();
    expect(res.status).toBe(200);
    await pollUntil(() => {
      const after = readTestDoc(contentDir, documentPath);
      return after.includes('body-v2-native') && after.includes('appended-by-agent-still-on-v1');
    });
  });

  test('edit_document find/replace: runs against the live (disk-reflecting) content', async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    const { port, contentDir } = server;
    const documentPath = `reconcile-patch-${randomUUID()}.md`;
    const filePath = join(contentDir, documentPath);

    await agentWriteMd(port, '# Doc\n\nBANANA here\n', { documentPath, position: 'replace' });
    await pollUntil(() => readTestDoc(contentDir, documentPath).includes('BANANA'));

    writeFileSync(filePath, '# Doc\n\nBANANA here\n\nnative-extra-line\n', 'utf-8');

    await agentPatch(port, 'BANANA', 'CHERRY', documentPath);

    const after = readTestDoc(contentDir, documentPath);
    expect(after).toContain('CHERRY');
    expect(after).not.toContain('BANANA');
    expect(after).toContain('native-extra-line');
  });

  test('edit_frontmatter: the native body edit is preserved while the FM patch applies', async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    const { port, contentDir } = server;
    const documentPath = `reconcile-fm-${randomUUID()}.md`;
    const filePath = join(contentDir, documentPath);

    await agentWriteMd(port, '# Doc\n\nbody-original\n', { documentPath, position: 'replace' });
    await pollUntil(() => readTestDoc(contentDir, documentPath).includes('body-original'));

    writeFileSync(filePath, '# Doc\n\nbody-original\n\nnative-body-line\n', 'utf-8');

    const res = await frontmatterPatchRequest(server, documentPath, {
      set: { title: 'New Title' },
    });
    expect(res.status).toBe(200);

    const after = readTestDoc(contentDir, documentPath);
    expect(after).toContain('New Title');
    expect(after).toContain('native-body-line');
  });

  test(UNFLUSHED_KEEPS_ALL, async () => {
    await agentAppendOverClientAndDiskEdits(
      UNFLUSHED,
      async ({ res, contentDir, documentPath, serverYtext }) => {
        expect(res.status).toBe(200);
        await pollUntil(() => serverYtext().includes('agent-line'));
        expect(serverYtext()).toContain('disk-oob-line');
        expect(serverYtext()).toContain('crdt-unflushed-line');
        await pollUntil(() => {
          const d = readTestDoc(contentDir, documentPath);
          return (
            d.includes('agent-line') &&
            d.includes('crdt-unflushed-line') &&
            d.includes('disk-oob-line')
          );
        });
      },
    );
  });

  test('arrival-order independence: file-watcher merges first, agent write does not re-ingest and revert it', async () => {
    const barrier = publicationBarrier();
    server = await createTestServer({
      debounce: 300_000,
      maxDebounce: 600_000,
      ...barrier.options,
    });
    const { port, contentDir } = server;
    const documentPath = `reconcile-watcher-first-${randomUUID()}.md`;
    const filePath = join(contentDir, documentPath);

    writeFileSync(filePath, '# Doc\n\nseed-body\n', 'utf-8');

    let clients: TestClient[] = [];
    try {
      clients = await createTestClients(port, { count: 1, documentPath });
      const client = clients[0];
      if (!client) throw new Error('client setup failed');
      await pollUntil(() => client.ytext.toString().includes('seed-body'));

      barrier.hold(documentPath);

      client.doc.transact(() => {
        client.ytext.insert(client.ytext.length, '\ncrdt-unflushed-line\n');
      });
      const serverYtext = () =>
        server?.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
      await pollUntil(() => serverYtext().includes('crdt-unflushed-line'));
      await barrier.settle(server);
      expect(readTestDoc(contentDir, documentPath)).not.toContain('crdt-unflushed-line');
      barrier.expectHeld();

      writeFileSync(filePath, '# Doc\n\nseed-body\n\ndisk-oob-line\n', 'utf-8');
      await pollUntil(() => serverYtext().includes('disk-oob-line'), 10_000);
      expect(serverYtext()).toContain('crdt-unflushed-line');
      await barrier.settle(server);
      expect(readTestDoc(contentDir, documentPath)).not.toContain('crdt-unflushed-line');

      const res = await agentWriteMdRequest(port, {
        documentPath,
        markdown: 'agent-line\n',
        position: 'append',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        warning?: unknown;
        warnings?: Array<{ code?: string }>;
      };
      expect(body.warnings?.some((w) => w.code === 'disk_edit_reconciled')).not.toBe(true);
      expect(body.warning).toBeUndefined();
      await barrier.settle(server);
      expect(readTestDoc(contentDir, documentPath)).not.toContain('crdt-unflushed-line');
      barrier.release();
      await barrier.settle(server);

      await pollUntil(() => serverYtext().includes('agent-line'));
      expect(serverYtext()).toContain('disk-oob-line');
      expect(serverYtext()).toContain('crdt-unflushed-line');

      await pollUntil(() => {
        const d = readTestDoc(contentDir, documentPath);
        return (
          d.includes('agent-line') &&
          d.includes('crdt-unflushed-line') &&
          d.includes('disk-oob-line')
        );
      });
      for (const client of clients) await client.cleanup();
      clients = [];
      await expectStoreReopens(server, documentPath);
    } finally {
      barrier.release();
      for (const c of clients) {
        await c.cleanup();
      }
    }
  });

  test(OVERLAP_KEEPS_BOTH, async () => {
    await agentAppendOverClientAndDiskEdits(
      OVERLAPPING,
      async ({ res, contentDir, documentPath, serverYtext }) => {
        expect(res.status).toBe(200);
        const kept = (text: string) =>
          text.includes('shared-line crdt-version') &&
          text.includes('shared-line disk-version') &&
          text.includes('agent-line');
        await pollUntil(() => kept(serverYtext()));
        await pollUntil(() => kept(readTestDoc(contentDir, documentPath)));
      },
    );
  });

  test(MARKERS_DISCARDED, async () => {
    await agentAppendOverClientAndDiskEdits(
      MARKED,
      async ({ res, contentDir, documentPath, serverYtext }) => {
        expect(res.status).toBe(200);
        const kept = (text: string) =>
          !text.includes('<<<<<<<') &&
          text.includes('crdt-unflushed-line') &&
          text.includes('agent-line');
        await pollUntil(() => kept(serverYtext()));
        await pollUntil(() => kept(readTestDoc(contentDir, documentPath)));
        const s = server;
        if (s === undefined) throw new Error('the server is gone');
        const api = createLocalApiClient({ validation: 'except-outputs', origin: s.baseUrl });
        const { items: notices } = await api.docNotices.list({});
        expect(
          notices.filter((notice) => notice.kind === 'unknown' || notice.path === documentPath),
        ).toEqual([]);
      },
    );
  });

  test('rename: the renamed doc carries the newer out-of-band disk content', async () => {
    server = await createTestServer({ debounce: 50, maxDebounce: 200 });
    const { port, contentDir } = server;
    const fromDoc = `reconcile-rename-from-${randomUUID()}.md`;
    const toDoc = `reconcile-rename-to-${randomUUID()}.md`;
    const fromPath = join(contentDir, fromDoc);

    await agentWriteMd(port, '# V1\n\nbody-v1\n', { documentPath: fromDoc, position: 'replace' });
    await pollUntil(() => readTestDoc(contentDir, fromDoc).includes('body-v1'));

    writeFileSync(fromPath, '# V2 NATIVE OUT-OF-BAND EDIT\n\nbody-v2-native\n', 'utf-8');

    const res = await renamePath(port, fromDoc, toDoc);
    expect(res.status).toBe(200);

    const after = readTestDoc(contentDir, toDoc);
    expect(after).toContain('body-v2-native');
  });
});
