import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMd,
  brainApiUrl,
  createTestServer,
  documentIdOf,
  fetchDocument,
  fetchDocumentHeadings,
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

describe('listDocumentHeadings envelope', () => {
  test('happy path answers the headings as JSON', async () => {
    const docName = `headings-${crypto.randomUUID().slice(0, 8)}`;
    await agentWriteMd(server.port, '# One\n\n## Two\n', { docName, position: 'replace' });
    const id = await documentIdOf(server.port, `${docName}.md`);
    await vi.waitFor(
      async () => {
        const single = await (await fetchDocument(server.port, id)).json();
        expect(single).toMatchObject({ id, path: `${docName}.md`, title: 'One' });
        const res = await fetchDocumentHeadings(server.port, id);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toMatch(/^application\/json/);
        expect(await res.json()).toEqual({
          document: single,
          items: [
            { level: 1, text: 'One', slug: 'one' },
            { level: 2, text: 'Two', slug: 'two' },
          ],
          nextCursor: null,
        });
      },
      { timeout: 20_000, interval: 250 },
    );
  });

  test.each(['not a document id', '6ca40ab2-81f0-4a30-bec3-906bf6a0e2da'])(
    'a documentId of %j naming no live document answers NOT_FOUND',
    async (documentId) => {
      const res = await fetchDocumentHeadings(server.port, documentId);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        defined: true,
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document', type: 'urn:openknowledge:error:doc-not-found' },
      });
    },
  );

  test('a POST matches no operation', async () => {
    const id = await documentIdOf(server.port, 'test-doc.md');
    const res = await fetch(brainApiUrl(server.port, `documents/${id}/headings`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });
});
