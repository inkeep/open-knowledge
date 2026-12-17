import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { CustodyStore } from './custody-store.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('delete resolution against the real server', () => {
  let dbDir: string;
  let custody: CustodyStore;
  const clients: TestClient[] = [];

  beforeEach(() => {
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-delete-e2e-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.cleanup();
    custody.close();
    rmSync(dbDir, { recursive: true, force: true });
  });

  function seedServerDoc(body: string): string {
    const documentPath = `daemon-${crypto.randomUUID()}.md`;
    writeFileSync(join(server.contentDir, documentPath), body, 'utf-8');
    return documentPath;
  }

  test('a zero-byte local read escalates to a conflict and never empties the server doc', async () => {
    const workspaceId = 'ws-empty';
    const body = '# Title\n\nSubstantial synced content that must not vanish on one bad read.\n';
    const documentPath = seedServerDoc(body);
    const reader = await createTestClient(server.port, documentPath);
    clients.push(reader);
    await pollUntil(() => getServerState(server, documentPath)?.ytext.toString() === body);

    const decision = decideLocalPush(body, '');
    expect(decision.kind).toBe('conflict');
    if (decision.kind !== 'conflict') throw new Error('expected a conflict decision');
    expect(decision.record.reason).toBe('suspect-emptying');
    custody.recordConflict({ workspaceId, docId: documentPath }, decision.record);
    expect(custody.readConflicts({ workspaceId, docId: documentPath })).toHaveLength(1);

    expect(getServerState(server, documentPath)?.ytext.toString()).toBe(body);
  });
});
