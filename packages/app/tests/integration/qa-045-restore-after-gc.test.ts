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
  restoreVersionRequest,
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
    const documentPath = `qa045-${randomUUID().slice(0, 8)}.md`;

    await agentWriteMd(server.port, LIVE, { documentPath, position: 'replace' });
    await awaitWipCommits(server, documentPath, 1);
    const before = await pollDiskContentStable(
      join(server.contentDir, documentPath),
      (c) => c.includes('live body anchor'),
      { timeoutMs: 5000, settleMs: 200 },
    );

    const hist = await fetchDocumentVersions(server.port, documentPath, { limit: 100 });
    const listed = ((await hist.json()) as { items: Array<{ version: string }> }).items;
    const positions = listed.map((e) => parseDocumentVersion(e.version));
    const head = positions[0];
    if (head === undefined) throw new Error(`unparseable version ${listed[0]?.version}`);
    const past = Math.max(...positions.map((p) => p?.seq ?? 0)) + 1000;
    const gone = formatDocumentVersion(head.epoch, past);
    expect(parseDocumentVersion(gone)).toEqual({ epoch: head.epoch, seq: past });
    expect(listed.some((e) => e.version === gone)).toBe(false);

    const readRes = await fetchDocumentVersion(server.port, documentPath, gone);
    expect(readRes.status).toBe(404);

    const rbRes = await restoreVersionRequest(server, { documentPath, version: gone });
    expect(rbRes.status).toBeGreaterThanOrEqual(400);
    expect(rbRes.status).toBeLessThan(500);
    expect(await rbRes.json()).toMatchObject({
      data: { type: expect.stringMatching(/^urn:openknowledge:error:/) },
    });

    const after = readTestDoc(server.contentDir, documentPath);
    expect(after).toBe(before);
  }, 60_000);
});
