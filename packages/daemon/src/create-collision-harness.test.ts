import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CreateCollisionResolver, connectionCollisionClient } from './create-collision.ts';
import { CustodyStore } from './custody-store.ts';
import { createDaemonLogger } from './logger.ts';
import { NoticeRecorder } from './notices.ts';

const decoder = new TextDecoder();

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('create-collision against the real server', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-collision-e2e-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-collision-e2e-db-'));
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
    const documentPath = `daemon-${crypto.randomUUID()}.md`;
    writeFileSync(join(server.contentDir, documentPath), body, 'utf-8');
    return documentPath;
  }

  function makeResolver(workspaceId: string): CreateCollisionResolver {
    return new CreateCollisionResolver({
      workspaceId,
      boundFolder: folder,
      custody,
      server: connectionCollisionClient(server.baseUrl),
      notices: new NoticeRecorder(
        custody,
        createDaemonLogger('collision-e2e', { level: 'silent' }),
      ),
      actor: 'ab12cd34',
      now: () => Date.UTC(2026, 9, 20, 10, 10, 10),
    });
  }

  test('adopts the existing docId when local bytes are identical, without seeding the server', async () => {
    const workspaceId = 'ws-adopt';
    const body = '# Shared\n\nidentical body\n';
    const documentPath = seedServerDoc(body);
    const reader = await createTestClient(server.port, documentPath);
    clients.push(reader);
    await pollUntil(() => getServerState(server, documentPath)?.ytext.toString() === body);

    const relPath = documentPath;
    writeFileSync(join(folder, relPath), body, 'utf-8');
    const inode = Number(statSync(join(folder, relPath)).ino);

    const resolution = await makeResolver(workspaceId).resolve(
      { relPath, content: body, inode },
      1,
    );

    expect(resolution).toEqual({ kind: 'adopted', docId: documentPath, content: body });
    const key = { workspaceId, docId: documentPath };
    expect(custody.findMappingByPath(workspaceId, relPath)?.docId).toBe(documentPath);

    const replica = custody.readReplica(key);
    if (replica === null)
      throw new Error('expected the replica to be seeded from the server ledger');
    const seeded = new Y.Doc();
    Y.applyUpdate(seeded, replica.updateBytes);
    expect(seeded.getText('source').toString()).toBe(body);
    seeded.destroy();

    const base = custody.readBase(key);
    if (base === null) throw new Error('expected base to be set');
    expect(decoder.decode(base.baseBytes)).toBe(body);

    expect(getServerState(server, documentPath)?.ytext.toString()).toBe(body);
  });

  test('moves the local file to its conflict copy and records a notice when bytes differ, leaving the server untouched', async () => {
    const workspaceId = 'ws-suffix';
    const serverBody = '# Server\n\nserver content\n';
    const localBody = '# Local\n\ndifferent local content\n';
    const documentPath = seedServerDoc(serverBody);
    const reader = await createTestClient(server.port, documentPath);
    clients.push(reader);
    await pollUntil(() => getServerState(server, documentPath)?.ytext.toString() === serverBody);

    const relPath = documentPath;
    writeFileSync(join(folder, relPath), localBody, 'utf-8');

    const resolution = await makeResolver(workspaceId).resolve(
      { relPath, content: localBody, inode: null },
      1,
    );

    const expectedRel = `${relPath}.sync-conflict-20261020-101010-ab12cd34`;
    expect(resolution).toEqual({
      kind: 'conflict-copy',
      fromRelPath: relPath,
      toRelPath: expectedRel,
    });
    expect(existsSync(join(folder, relPath))).toBe(false);
    expect(readFileSync(join(folder, expectedRel), 'utf-8')).toBe(localBody);

    const notices = custody.readNotices(workspaceId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      actor: 'file-system',
      doc: documentPath,
      reason: 'create-collision-suffixed',
      detail: expectedRel,
    });
    expect(custody.readConflicts({ workspaceId, docId: documentPath })).toHaveLength(0);

    expect(getServerState(server, documentPath)?.ytext.toString()).toBe(serverBody);
  });
});
