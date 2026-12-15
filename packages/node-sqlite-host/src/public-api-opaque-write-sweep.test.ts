import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { listsLocalGuardRefusal } from '@inkeep/openknowledge-core/public-api/guard-refusals';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { OPAQUE_ORIGIN_REFUSAL_DETAIL } from '../../server/src/ingress-policy.ts';
import { type RawResponse, rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const FILLED_ID = '00000000-0000-4000-8000-000000000001';
const OPAQUE_ORIGINS = ['null', 'file://'] as const;
const OPAQUE_ORIGIN_REFUSAL = {
  defined: true,
  code: 'INVALID_ORIGIN',
  message: `Origin not allowed. ${OPAQUE_ORIGIN_REFUSAL_DETAIL}`,
};
const UNKNOWN_ROUTE = expect.objectContaining({
  defined: false,
  code: 'NOT_FOUND',
  message: 'Route not found',
});
const LOCAL_BRAIN = 'local';
const COMMENTS = `/v1/brains/${LOCAL_BRAIN}/comments`;
const KNOWN_LOCAL_WRITES = ['brains.comments.create', 'brains.comments.messages.create'];

const POST_WRITES = listPublicApiProcedures(publicApiContract)
  .filter(({ route, meta }) => route.method === 'POST' && meta.effect !== 'read')
  .map(({ path, route }) => {
    const url = route.path.replaceAll(/\{(\w+)\}/g, (_match, name: string) =>
      name === 'brainId' || name === 'workspaceId' ? LOCAL_BRAIN : FILLED_ID,
    );
    return {
      procedure: path.join('.'),
      listsOriginRefusal: listsLocalGuardRefusal('origin-not-allowed', 'POST', url),
      url,
    };
  });

function corsHeaders(response: RawResponse): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(response.headers).filter(([name]) => name.startsWith('access-control-')),
  );
}

function variesOnOrigin(response: RawResponse): boolean {
  return [response.headers.vary ?? []]
    .flat()
    .flatMap((value) => value.split(','))
    .some((name) => name.trim().toLowerCase() === 'origin');
}

function isUnknownRoute(response: RawResponse): boolean {
  if (response.status !== 404) return false;
  const body = JSON.parse(response.body) as { code?: unknown; message?: unknown };
  return body.code === 'NOT_FOUND' && body.message === 'Route not found';
}

describe('opaque-origin writes to /v1 on the folder host', () => {
  let rig: FolderHostRig;
  let threadId = '';
  const served: string[] = [];

  async function threadIds(): Promise<string[]> {
    const listed = await rawRequest(rig.port, COMMENTS);
    expect(listed.status, listed.body).toBe(200);
    return (JSON.parse(listed.body) as { items: { id: string }[] }).items.map((item) => item.id);
  }

  beforeAll(async () => {
    rig = await bootFolderHostRig({ 'guide.md': '# Guide\n' });
    const connection = await rig.host.runtime.hocuspocus.openDirectConnection('guide.md');
    let docId: unknown;
    try {
      docId = connection.document?.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY);
    } finally {
      await connection.disconnect();
    }
    const created = await rawRequest(rig.port, COMMENTS, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({
        documentId: docId,
        target: { kind: 'document' },
        visibility: 'shared',
        body: 'A thread to delete',
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(created.status, created.body).toBe(201);
    threadId = (JSON.parse(created.body) as { id: string }).id;
  }, 60_000);

  afterAll(async () => {
    await rig?.close();
  });

  test('sweeps a non-empty set of POST writes', () => {
    expect(POST_WRITES.map((write) => write.procedure)).toEqual(
      expect.arrayContaining(KNOWN_LOCAL_WRITES),
    );
  });

  test.each(POST_WRITES)(
    'a bodyless POST to $procedure from an opaque origin is refused before it runs, or finds no route, with no CORS headers',
    async ({ procedure, listsOriginRefusal, url }) => {
      const routed = await rawRequest(rig.port, url, {
        method: 'POST',
        headers: { 'content-length': '0' },
      });
      const unserved = isUnknownRoute(routed);
      if (!unserved) served.push(procedure);
      const answers = await Promise.all(
        OPAQUE_ORIGINS.map((origin) =>
          rawRequest(rig.port, url, {
            method: 'POST',
            headers: { origin, 'content-length': '0' },
          }),
        ),
      );
      const refused = {
        status: 403,
        cors: {},
        body: { ...OPAQUE_ORIGIN_REFUSAL, defined: listsOriginRefusal },
      };
      const unrouted = { status: 404, cors: {}, body: UNKNOWN_ROUTE };
      for (const answer of answers)
        expect(unserved ? [refused, unrouted] : [refused]).toContainEqual({
          status: answer.status,
          cors: corsHeaders(answer),
          body: JSON.parse(answer.body),
        });
    },
  );

  test('swept every POST write the folder host serves', () => {
    expect(served).toEqual(expect.arrayContaining(KNOWN_LOCAL_WRITES));
  });

  test.each(OPAQUE_ORIGINS)(
    'a bodyless DELETE from the opaque origin %s is refused before it runs',
    async (origin) => {
      const answer = await rawRequest(rig.port, `${COMMENTS}/${threadId}`, {
        method: 'DELETE',
        headers: { origin, 'content-length': '0' },
      });
      expect({
        status: answer.status,
        cors: corsHeaders(answer),
        body: JSON.parse(answer.body),
      }).toEqual({ status: 403, cors: {}, body: OPAQUE_ORIGIN_REFUSAL });
      expect(await threadIds()).toContain(threadId);
    },
  );

  test('a bodyless DELETE with no Origin, as the desktop window sends it, reaches the procedure', async () => {
    const answer = await rawRequest(rig.port, `${COMMENTS}/${threadId}`, {
      method: 'DELETE',
      headers: { 'content-length': '0' },
    });
    expect({
      status: answer.status,
      allowOrigin: answer.headers['access-control-allow-origin'],
      body: JSON.parse(answer.body),
    }).toMatchObject({ status: 200, allowOrigin: undefined, body: { id: threadId } });
    expect(await threadIds()).not.toContain(threadId);
  });

  test.each([undefined, 'ok-app://localhost', 'its own page'])(
    'the API documents and reference answer a request from origin %s, and vary on the origin so a refused origin cannot read a cached answer',
    async (label) => {
      const origin = label === 'its own page' ? `http://127.0.0.1:${rig.port}` : label;
      const headers: Record<string, string> = origin === undefined ? {} : { origin };
      const document = await rawRequest(rig.port, '/v1/openapi.json', { headers });
      expect({
        status: document.status,
        cors: corsHeaders(document),
        varies: variesOnOrigin(document),
      }).toEqual({
        status: 200,
        cors: { 'access-control-allow-origin': '*' },
        varies: true,
      });
      for (const path of ['/v1/local/openapi.json', '/v1/local/openapi%2Ejson']) {
        const localDocument = await rawRequest(rig.port, path, { headers });
        expect({
          path,
          status: localDocument.status,
          allowOrigin: localDocument.headers['access-control-allow-origin'],
          varies: variesOnOrigin(localDocument),
        }).toEqual({
          path,
          status: 200,
          allowOrigin: '*',
          varies: true,
        });
      }
      const reference = await rawRequest(rig.port, '/v1/docs', { headers });
      expect({
        status: reference.status,
        cors: corsHeaders(reference),
        varies: variesOnOrigin(reference),
      }).toEqual({
        status: 200,
        cors: {},
        varies: true,
      });
    },
  );

  test.each(['null', 'https://example.com'])(
    'the public OpenAPI document and API reference refuse the origin %s, as the local API does',
    async (origin) => {
      for (const path of ['/v1/openapi.json', '/v1/docs']) {
        const answer = await rawRequest(rig.port, path, { headers: { origin } });
        expect({
          path,
          status: answer.status,
          cors: corsHeaders(answer),
          varies: variesOnOrigin(answer),
          body: JSON.parse(answer.body),
          requestId: answer.headers['x-request-id'],
        }).toEqual({
          path,
          status: 403,
          cors: {},
          varies: true,
          body: {
            defined: false,
            code: 'INVALID_ORIGIN',
            message: expect.stringMatching(/^Origin not allowed\. /),
          },
          requestId: expect.any(String),
        });
      }
    },
  );
});
