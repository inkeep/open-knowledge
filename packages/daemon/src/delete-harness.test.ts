import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { decideLocalPush } from './apply-decision.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import { DeleteSync, serverDeleteClient } from './delete-sync.ts';
import { createDaemonLogger } from './logger.ts';
import { NoticeRecorder } from './notices.ts';
import { Trash } from './trash.ts';

const encoder = new TextEncoder();

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('delete resolution against the real server', () => {
  let folder: string;
  let dbDir: string;
  let stateDir: string;
  let trashDir: string;
  let custody: CustodyStore;
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-delete-e2e-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-delete-e2e-db-'));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-delete-e2e-state-')));
    trashDir = join(stateDir, 'trash');
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
    expect(folder).not.toBe(realpathSync(server.contentDir));
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.cleanup();
    custody.close();
    for (const dir of [folder, dbDir, stateDir]) rmSync(dir, { recursive: true, force: true });
  });

  function seedServerDoc(body: string): string {
    const docName = `daemon-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    return docName;
  }

  function seedCustody(workspaceId: string, docName: string, content: string): void {
    custody.commit({
      key: { workspaceId, docId: docName },
      seq: 1,
      replicaUpdate: encoder.encode(`replica:${content}`),
      baseBytes: encoder.encode(content),
      mapping: {
        relPath: `${docName}.md`,
        contentHash: contentHash(content),
        size: content.length,
        mtimeMs: 1,
      },
    });
  }

  function makeDeleteSync(workspaceId: string): DeleteSync {
    return new DeleteSync({
      workspaceId,
      boundFolder: folder,
      custody,
      server: serverDeleteClient(server.baseUrl),
      trash: new Trash({ boundFolder: folder, trashDir }),
      notices: new NoticeRecorder(custody, createDaemonLogger('delete-e2e', { level: 'silent' })),
    });
  }

  test('a local delete propagates to the server when the server side is unchanged since base', async () => {
    const workspaceId = 'ws-propagate';
    const body = '# Doc\n\nunchanged since base\n';
    const docName = seedServerDoc(body);
    seedCustody(workspaceId, docName, body);

    const outcome = await makeDeleteSync(workspaceId).resolveLocalDelete(
      { docId: docName, relPath: `${docName}.md` },
      2,
    );

    expect(outcome).toEqual({ kind: 'propagated' });
    await pollUntil(() => getServerState(server, docName) === null);
    expect(getServerState(server, docName)).toBeNull();
    expect(custody.findMappingByPath(workspaceId, `${docName}.md`)).toBeNull();
    expect(custody.findTombstoneByHash(workspaceId, contentHash(body))?.docId).toBe(docName);
  });

  test('a local delete racing a remote edit loses: the server doc survives and a notice is recorded', async () => {
    const workspaceId = 'ws-race';
    const body = '# Doc\n\noriginal body\n';
    const docName = seedServerDoc(body);
    seedCustody(workspaceId, docName, body);

    const editor = await createTestClient(server.port, docName);
    clients.push(editor);
    await pollUntil(() => getServerState(server, docName)?.ytext.toString() === body);
    editor.doc.transact(() => editor.ytext.insert(editor.ytext.length, 'REMOTE EDIT\n'));
    const edited = `${body}REMOTE EDIT\n`;
    await pollUntil(() => getServerState(server, docName)?.ytext.toString() === edited);

    const outcome = await makeDeleteSync(workspaceId).resolveLocalDelete(
      { docId: docName, relPath: `${docName}.md` },
      2,
    );

    expect(outcome.kind).toBe('kept');
    expect(getServerState(server, docName)?.ytext.toString()).toBe(edited);
    expect(custody.findMappingByPath(workspaceId, `${docName}.md`)?.docId).toBe(docName);
    const notices = custody.readNotices(workspaceId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      actor: 'file-system',
      doc: docName,
      reason: 'delete-lost-to-edit',
    });
  });

  test('a zero-byte local read escalates to a conflict and never empties the server doc', async () => {
    const workspaceId = 'ws-empty';
    const body = '# Title\n\nSubstantial synced content that must not vanish on one bad read.\n';
    const docName = seedServerDoc(body);
    const reader = await createTestClient(server.port, docName);
    clients.push(reader);
    await pollUntil(() => getServerState(server, docName)?.ytext.toString() === body);

    const decision = decideLocalPush(body, '');
    expect(decision.kind).toBe('conflict');
    if (decision.kind !== 'conflict') throw new Error('expected a conflict decision');
    expect(decision.record.reason).toBe('suspect-emptying');
    custody.recordConflict({ workspaceId, docId: docName }, decision.record);
    expect(custody.readConflicts({ workspaceId, docId: docName })).toHaveLength(1);

    expect(getServerState(server, docName)?.ytext.toString()).toBe(body);
  });
});
