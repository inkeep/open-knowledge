import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMd,
  brainApiUrl,
  createTestServer,
  type DocumentVersionPage,
  documentIdOf,
  fetchDocumentVersions,
  fetchDocumentVersionsById,
  type PublicApiErrorBody,
  type TestServer,
} from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function uniqueDoc(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

describe('listDocumentVersions envelope', () => {
  test('happy path answers a version page for an existing doc', async () => {
    const documentPath = uniqueDoc('history-doc');
    await agentWriteMd(server.port, '# Hello\n', { documentPath, position: 'replace' });

    const res = await fetchDocumentVersions(server.port, `${documentPath}.md`, { limit: 10 });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const body = (await res.json()) as DocumentVersionPage;
    expect(Array.isArray(body.items)).toBe(true);
    expect(body).toHaveProperty('nextCursor');
    expect(body).not.toHaveProperty('total');
    expect(body).not.toHaveProperty('ok');
  });

  test.each(['not a document id', '6ca40ab2-81f0-4a30-bec3-906bf6a0e2da'])(
    'a documentId of %j naming no live document answers NOT_FOUND',
    async (documentId) => {
      const res = await fetchDocumentVersionsById(server.port, documentId, { limit: 10 });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
      });
    },
  );

  test('an invalid cursor is refused with BAD_REQUEST', async () => {
    const documentPath = uniqueDoc('cursor-doc');
    await agentWriteMd(server.port, '# Cursor\n', { documentPath, position: 'replace' });
    const res = await fetchDocumentVersions(server.port, `${documentPath}.md`, {
      cursor: 'not-a-cursor!',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('BAD_REQUEST');
  });

  test('concurrent identical requests stay consistent through the single-flight path (no shared-state corruption)', async () => {
    const documentPath = uniqueDoc('sf-doc');
    await agentWriteMd(server.port, '# Coalesce\n', { documentPath, position: 'replace' });

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetchDocumentVersions(server.port, `${documentPath}.md`, { limit: 10 }),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const bodies = (await Promise.all(responses.map((r) => r.json()))) as DocumentVersionPage[];
    const first = JSON.stringify(bodies[0]?.items);
    expect(bodies.every((b) => JSON.stringify(b.items) === first)).toBe(true);
  });

  test('a DELETE matches no operation', async () => {
    const documentPath = uniqueDoc('delete-doc');
    await agentWriteMd(server.port, '# Delete\n', { documentPath, position: 'replace' });
    const documentId = await documentIdOf(server.port, `${documentPath}.md`);
    const res = await fetch(brainApiUrl(server.port, `documents/${documentId}/versions`), {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });
});
