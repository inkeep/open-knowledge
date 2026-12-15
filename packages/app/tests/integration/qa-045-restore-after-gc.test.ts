import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { formatDocumentVersion, parseDocumentVersion } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  awaitWipCommits,
  createTestServer,
  fetchDocumentVersion,
  fetchDocumentVersions,
  pollDiskContentStable,
  readTestDoc,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;
afterEach(async () => {
  await server?.cleanup();
  server = undefined;
});

const LIVE = '# Live\n\nlive body anchor\n';

describe('restore of a version the history no longer holds', () => {
  test('a version id the history does not hold fails loudly on read and restore and leaves the document byte-identical', async () => {
    server = await createTestServer();
    const docName = `qa045-${randomUUID().slice(0, 8)}`;

    await agentWriteMd(server.port, LIVE, { docName, position: 'replace' });
    await awaitWipCommits(server, `${docName}.md`, 1);
    const before = await pollDiskContentStable(
      join(server.contentDir, `${docName}.md`),
      (c) => c.includes('live body anchor'),
      { timeoutMs: 5000, settleMs: 200 },
    );

    const hist = await fetchDocumentVersions(server.port, `${docName}.md`, { limit: 100 });
    const listed = ((await hist.json()) as { items: Array<{ version: string }> }).items;
    const positions = listed.map((e) => parseDocumentVersion(e.version));
    const head = positions[0];
    if (head === undefined) throw new Error(`unparseable version ${listed[0]?.version}`);
    const past = Math.max(...positions.map((p) => p?.seq ?? 0)) + 1000;
    const gone = formatDocumentVersion(head.epoch, past);
    expect(parseDocumentVersion(gone)).toEqual({ epoch: head.epoch, seq: past });
    expect(listed.some((e) => e.version === gone)).toBe(false);

    const readRes = await fetchDocumentVersion(server.port, `${docName}.md`, gone);
    expect(readRes.status).toBe(404);

    const rbRes = await fetch(`http://127.0.0.1:${server.port}/api/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docName, version: gone }),
    });
    expect(rbRes.status).toBeGreaterThanOrEqual(400);
    expect(rbRes.status).toBeLessThan(500);
    const problem = (await rbRes.json()) as { type?: string };
    expect(typeof problem.type).toBe('string');
    expect(problem.type?.startsWith('urn:openknowledge:error:')).toBe(true);

    const after = readTestDoc(server.contentDir, docName);
    expect(after).toBe(before);
  }, 60_000);
});
