import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMd,
  agentWriteMdNewestVersion,
  brainApiUrl,
  createTestServer,
  documentIdOf,
  fetchDocumentVersion,
  fetchDocumentVersionById,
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

const VERSION_NOT_FOUND = {
  defined: true,
  code: 'NOT_FOUND',
  message: 'Version not found',
  data: { resource: 'version', type: 'urn:openknowledge:error:version-not-found' },
};

function uniqueDoc(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

async function existingDoc(prefix: string): Promise<string> {
  const docName = uniqueDoc(prefix);
  await agentWriteMd(server.port, '# Present\n', { docName, position: 'replace' });
  return `${docName}.md`;
}

describe('getDocumentVersion envelope', () => {
  test('happy path answers the version content', async () => {
    const docName = uniqueDoc('history-version-happy');
    const sha = await agentWriteMdNewestVersion(server.port, '# Hello\n', {
      docName,
      position: 'replace',
    });
    expect(sha).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[1-9][0-9]*$/,
    );

    const res = await fetchDocumentVersion(server.port, `${docName}.md`, sha);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.version).toBe(sha);
    expect(body.content).toContain('# Hello');
    expect(Number.isNaN(Date.parse(String(body.endedAt)))).toBe(false);
    expect(Object.keys(body).sort()).toEqual([
      'brainId',
      'content',
      'contributors',
      'documentId',
      'endedAt',
      'previousVersion',
      'rename',
      'startedAt',
      'summaries',
      'version',
    ]);
  });

  test('a URL-unsafe version is refused with BAD_REQUEST', async () => {
    const res = await fetchDocumentVersion(server.port, await existingDoc('unsafe'), 'bad version');
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('BAD_REQUEST');
  });

  test('a non-hex but URL-safe version is not found, not a format rejection', async () => {
    const res = await fetchDocumentVersion(
      server.port,
      await existingDoc('nonhex'),
      'not-a-hex-version',
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(VERSION_NOT_FOUND);
  });

  test('a valid SHA naming no commit answers NOT_FOUND naming the version', async () => {
    const fakeSha = '0123456789abcdef0123456789abcdef01234567';
    const res = await fetchDocumentVersion(server.port, await existingDoc('missing'), fakeSha);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(VERSION_NOT_FOUND);
  });

  test('a POST matches no operation', async () => {
    const fakeSha = '0123456789abcdef0123456789abcdef01234567';
    const documentId = await documentIdOf(server.port, await existingDoc('post'));
    const res = await fetch(
      brainApiUrl(server.port, `documents/${documentId}/versions/${fakeSha}`),
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('NOT_FOUND');
  });

  test('a version of a documentId naming no live document answers NOT_FOUND naming the document', async () => {
    const fakeSha = '0123456789abcdef0123456789abcdef01234567';
    const res = await fetchDocumentVersionById(server.port, crypto.randomUUID(), fakeSha);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      defined: true,
      code: 'NOT_FOUND',
      message: 'Document not found',
      data: { resource: 'document', type: 'urn:openknowledge:error:doc-not-found' },
    });
  });
});
