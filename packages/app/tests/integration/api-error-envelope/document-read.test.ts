import { randomUUID } from 'node:crypto';
import { DocumentContentSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  brainApiUrl,
  createTestServer,
  fetchDocumentContent,
  fetchDocumentContentById,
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

const DOCUMENT_NOT_FOUND_DATA = {
  resource: 'document',
  type: 'urn:openknowledge:error:document-not-found',
};

describe('lookupDocumentContent envelope', () => {
  test('happy path answers the document as JSON', async () => {
    const res = await fetchDocumentContent(server.port, 'test-doc.md');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);

    const parsed = DocumentContentSchema.parse(await res.json());
    expect(parsed.document.path).toBe('test-doc.md');
    expect(typeof parsed.content).toBe('string');
    expect(parsed.etag).toBeTruthy();
  });

  test('the content read by ID answers the same document, source and etag', async () => {
    const byPath = DocumentContentSchema.parse(
      await (await fetchDocumentContent(server.port, 'test-doc.md')).json(),
    );
    const res = await fetchDocumentContentById(server.port, byPath.document.id);
    expect(res.status).toBe(200);
    expect(DocumentContentSchema.parse(await res.json())).toEqual(byPath);
  });

  test('a path without its extension names no document', async () => {
    const res = await fetchDocumentContent(server.port, 'test-doc');
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).data).toEqual(DOCUMENT_NOT_FOUND_DATA);
  });

  test('an unsafe path is refused with BAD_REQUEST', async () => {
    const res = await fetchDocumentContent(server.port, '../../etc/passwd.md');
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('BAD_REQUEST');
  });

  test('a reserved system path is refused with BAD_REQUEST', async () => {
    const res = await fetchDocumentContent(server.port, '__system__');
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('RESERVED_DOCUMENT_NAME');
  });

  test('a non-existent path answers NOT_FOUND naming the document', async () => {
    const res = await fetchDocumentContent(
      server.port,
      `does-not-exist-${randomUUID().slice(0, 8)}.md`,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('NOT_FOUND');
    expect(body.data).toEqual(DOCUMENT_NOT_FOUND_DATA);
  });

  test('an ID naming no live document answers NOT_FOUND naming the document', async () => {
    const res = await fetchDocumentContentById(server.port, randomUUID());
    expect(res.status).toBe(404);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('NOT_FOUND');
    expect(body.data).toEqual(DOCUMENT_NOT_FOUND_DATA);
  });

  test('a POST matches no operation', async () => {
    const res = await fetch(brainApiUrl(server.port, 'documents/content'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });
});
