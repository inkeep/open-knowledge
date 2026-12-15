import { randomUUID } from 'node:crypto';
import { DocumentSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readListedDocumentNames } from '../../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  awaitFileWatcherIndexed,
  brainApiUrl,
  cliFetch,
  createPageRequest,
  createTestServer,
  fetchDocument,
  fetchDocumentContent,
  fetchDocumentLookup,
  type PublicApiErrorBody,
  pollUntil,
  type TestServer,
} from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function metaStatus(path: string): Promise<number> {
  return fetchDocumentLookup(server.port, path).then((res) => res.status);
}

function documentStatus(path: string): Promise<number> {
  return fetchDocumentContent(server.port, path).then((res) => res.status);
}

describe('lookupDocument envelope', () => {
  test('happy path answers the document metadata as JSON', async () => {
    const res = await fetchDocumentLookup(server.port, 'test-doc.md');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);

    const metadata = DocumentSchema.parse(await res.json());
    expect(metadata).toMatchObject({
      kind: 'document',
      path: 'test-doc.md',
      documentType: 'markdown',
    });
  });

  test('the document read by its ID answers the same metadata as the lookup', async () => {
    const lookedUp = await fetchDocumentLookup(server.port, 'test-doc.md');
    const metadata = DocumentSchema.parse(await lookedUp.json());

    const byId = await fetchDocument(server.port, metadata.id);
    expect(byId.status).toBe(200);
    expect(DocumentSchema.parse(await byId.json())).toEqual(metadata);
  });

  test('a path without its extension names no document', async () => {
    const res = await fetchDocumentLookup(server.port, 'test-doc');
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });

  test('an unsafe path is refused with BAD_REQUEST', async () => {
    const res = await fetchDocumentLookup(server.port, '../../etc/passwd.md');
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('BAD_REQUEST');
  });

  test('a reserved system path is refused with BAD_REQUEST', async () => {
    const res = await fetchDocumentLookup(server.port, '__system__.md');
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('RESERVED_DOC_NAME');
  });

  test('an absent path answers NOT_FOUND naming the document', async () => {
    const res = await fetchDocumentLookup(server.port, `absent-${randomUUID()}.md`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('NOT_FOUND');
    expect(body.data).toEqual({
      resource: 'document',
      type: 'urn:openknowledge:error:doc-not-found',
    });
  });

  test('an ID naming no live document answers NOT_FOUND naming the document', async () => {
    const res = await fetchDocument(server.port, randomUUID());
    expect(res.status).toBe(404);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('NOT_FOUND');
    expect(body.data).toEqual({
      resource: 'document',
      type: 'urn:openknowledge:error:doc-not-found',
    });
  });

  test('a POST matches no operation', async () => {
    const res = await cliFetch(brainApiUrl(server.port, 'documents/lookup'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });
});

describe('lookupDocument and lookupDocumentContent agree on status', () => {
  test('present, absent, and reserved paths answer with matching status on both reads', async () => {
    expect(await metaStatus('test-doc.md')).toBe(await documentStatus('test-doc.md'));

    const absent = `absent-${randomUUID()}.md`;
    expect(await metaStatus(absent)).toBe(await documentStatus(absent));

    expect(await metaStatus('__system__.md')).toBe(await documentStatus('__system__.md'));
  });

  test('status stays in agreement across a create then delete lifecycle', async () => {
    const docName = `meta-agree-${randomUUID()}`;
    const path = `${docName}.md`;

    expect(await metaStatus(path)).toBe(404);
    expect(await documentStatus(path)).toBe(404);

    const created = await createPageRequest(server.port, { path });
    expect(created.ok).toBe(true);
    await awaitFileWatcherIndexed(server, docName);

    expect(await metaStatus(path)).toBe(200);
    expect(await metaStatus(path)).toBe(await documentStatus(path));

    const deleted = await cliFetch(`http://127.0.0.1:${server.port}/api/delete-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'file', path: docName }),
    });
    expect(deleted.status).toBe(200);

    await pollUntil(
      async () => !(await readListedDocumentNames(server.port)).includes(docName),
      10_000,
    );
    expect(await metaStatus(path)).toBe(await documentStatus(path));
  });
});
