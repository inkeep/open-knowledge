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

  function seedServerDoc(body: string): { stem: string; path: string } {
    const stem = `daemon-${crypto.randomUUID()}`;
    const path = `${stem}.md`;
    writeFileSync(join(server.contentDir, path), body, 'utf-8');
    return { stem, path };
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
    const { stem, path } = seedServerDoc('# Original\n\nbody\n');
    const client = await createTestClient(server.port, path);
    clients.push(client);
    client.ytext.insert(client.ytext.length, '\nEXTRA-HISTORY\n');
    await pollUntil(
      () => getServerState(server, path)?.ytext.toString().includes('EXTRA-HISTORY') ?? false,
    );

    const newRel = `${stem}-renamed.md`;
    bindLocalFileThenRename(workspaceId, path, path, newRel, '# Original\n\nbody\n');
    const sync = new RenameSync({
      workspaceId,
      boundFolder: folder,
      custody,
      server: httpRenameClient(server.baseUrl),
    });

    const result = await sync.propagateDiskRename(
      {
        docId: path,
        fromPath: path,
        toPath: newRel,
        contentHash: contentHash('# Original\n\nbody\n'),
      },
      2,
    );
    expect(result.renamed).toContainEqual({
      fromPath: path,
      toPath: newRel,
    });

    const reader = await createTestClient(server.port, newRel);
    clients.push(reader);
    await pollUntil(() => {
      const text = getServerState(server, newRel)?.ytext.toString() ?? '';
      return text.includes('Original') && text.includes('EXTRA-HISTORY');
    });
    expect(custody.findMappingByPath(workspaceId, newRel)?.docId).toBe(path);
    expect(custody.findMappingByPath(workspaceId, path)).toBeNull();
  });

  test('composes a disk rename with a concurrent remote edit rather than losing one', async () => {
    const workspaceId = 'ws-compose';
    const { stem, path } = seedServerDoc('# Doc\n\nbase line\n');
    const remote = await createTestClient(server.port, path);
    clients.push(remote);
    remote.ytext.insert(remote.ytext.length, '\nREMOTE-EDIT\n');
    await pollUntil(
      () => getServerState(server, path)?.ytext.toString().includes('REMOTE-EDIT') ?? false,
    );

    const newRel = `${stem}-moved.md`;
    bindLocalFileThenRename(workspaceId, path, path, newRel, '# Doc\n\nbase line\n');
    const sync = new RenameSync({
      workspaceId,
      boundFolder: folder,
      custody,
      server: httpRenameClient(server.baseUrl),
    });

    await sync.propagateDiskRename(
      {
        docId: path,
        fromPath: path,
        toPath: newRel,
        contentHash: contentHash('# Doc\n\nbase line\n'),
      },
      2,
    );

    const reader = await createTestClient(server.port, newRel);
    clients.push(reader);
    await pollUntil(() => {
      const text = getServerState(server, newRel)?.ytext.toString() ?? '';
      return text.includes('base line') && text.includes('REMOTE-EDIT');
    });
    expect(custody.findMappingByPath(workspaceId, newRel)?.docId).toBe(path);
  });
});
