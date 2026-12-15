import { mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import { httpRenameClient, RenameSync } from './rename-sync.ts';

const encoder = new TextEncoder();

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('disk rename against the real server', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-rename-e2e-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-rename-e2e-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
    expect(folder).not.toBe(realpathSync(server.contentDir));
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.cleanup();
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  function seedServerDoc(body: string): string {
    const docName = `daemon-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    return docName;
  }

  function bindLocalFileThenRename(
    workspaceId: string,
    docId: string,
    fromRel: string,
    toRel: string,
    body: string,
  ): void {
    writeFileSync(join(folder, fromRel), body, 'utf-8');
    const inode = Number(statSync(join(folder, fromRel)).ino);
    custody.commit({
      key: { workspaceId, docId },
      seq: 1,
      replicaUpdate: encoder.encode('replica'),
      baseBytes: encoder.encode(body),
      mapping: { relPath: fromRel, inode, contentHash: contentHash(body) },
    });
    renameSync(join(folder, fromRel), join(folder, toRel));
  }

  test('preserves server document identity and history under a disk rename', async () => {
    const workspaceId = 'ws-identity';
    const docName = seedServerDoc('# Original\n\nbody\n');
    const client = await createTestClient(server.port, docName);
    clients.push(client);
    client.ytext.insert(client.ytext.length, '\nEXTRA-HISTORY\n');
    await pollUntil(
      () => getServerState(server, docName)?.ytext.toString().includes('EXTRA-HISTORY') ?? false,
    );

    const newRel = `${docName}-renamed.md`;
    bindLocalFileThenRename(workspaceId, docName, `${docName}.md`, newRel, '# Original\n\nbody\n');
    const sync = new RenameSync({
      workspaceId,
      boundFolder: folder,
      custody,
      server: httpRenameClient(server.baseUrl),
    });

    const result = await sync.propagateDiskRename(
      {
        docId: docName,
        fromPath: `${docName}.md`,
        toPath: newRel,
        contentHash: contentHash('# Original\n\nbody\n'),
      },
      2,
    );
    expect(result.renamed).toContainEqual({
      fromDocName: docName,
      toDocName: `${docName}-renamed`,
    });

    const newDocName = `${docName}-renamed`;
    const reader = await createTestClient(server.port, newDocName);
    clients.push(reader);
    await pollUntil(() => {
      const text = getServerState(server, newDocName)?.ytext.toString() ?? '';
      return text.includes('Original') && text.includes('EXTRA-HISTORY');
    });
    expect(custody.findMappingByPath(workspaceId, newRel)?.docId).toBe(docName);
    expect(custody.findMappingByPath(workspaceId, `${docName}.md`)).toBeNull();
  });

  test('composes a disk rename with a concurrent remote edit rather than losing one', async () => {
    const workspaceId = 'ws-compose';
    const docName = seedServerDoc('# Doc\n\nbase line\n');
    const remote = await createTestClient(server.port, docName);
    clients.push(remote);
    remote.ytext.insert(remote.ytext.length, '\nREMOTE-EDIT\n');
    await pollUntil(
      () => getServerState(server, docName)?.ytext.toString().includes('REMOTE-EDIT') ?? false,
    );

    const newRel = `${docName}-moved.md`;
    bindLocalFileThenRename(workspaceId, docName, `${docName}.md`, newRel, '# Doc\n\nbase line\n');
    const sync = new RenameSync({
      workspaceId,
      boundFolder: folder,
      custody,
      server: httpRenameClient(server.baseUrl),
    });

    await sync.propagateDiskRename(
      {
        docId: docName,
        fromPath: `${docName}.md`,
        toPath: newRel,
        contentHash: contentHash('# Doc\n\nbase line\n'),
      },
      2,
    );

    const newDocName = `${docName}-moved`;
    const reader = await createTestClient(server.port, newDocName);
    clients.push(reader);
    await pollUntil(() => {
      const text = getServerState(server, newDocName)?.ytext.toString() ?? '';
      return text.includes('base line') && text.includes('REMOTE-EDIT');
    });
    expect(custody.findMappingByPath(workspaceId, newRel)?.docId).toBe(docName);
  });
});
