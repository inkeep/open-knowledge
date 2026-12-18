import { Agent, createServer, request as httpRequest } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import {
  causeError,
  causes,
  getPublicApiMeta,
  listPublicApiProcedures,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_ERROR_STATUS_MAP,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
  type PublicApiMeta,
  publicApiContract,
  publicApiDeprecation,
} from '@inkeep/openknowledge-core/public-api';
import { RegistrySkillListingSchema } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { defineMeta } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { os as bareOs, type Context, call, implement, ORPCError } from '@orpc/server';
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { MAX_BODY_BYTES } from '../http/request-body-policy.ts';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { brainAuthorization, localBrainAuthorizer } from './brain-authorization.ts';
import { brainOwnership } from './brain-ownership.ts';
import {
  type PublicApiConformanceTarget,
  registerPublicApiConformance,
  runPublicApiConformanceVector,
} from './conformance.test-helper.ts';
import {
  answeringCreatedOrExisting,
  assertNoDuplicateMiddleware,
  createPublicApiPolicyHandler,
  fetchRequestWithId,
  isPublicApiFailureStatus,
  isPublicApiPath,
  PUBLIC_API_FAILURE_CODES,
  type PublicApiFailure,
  publicApiCodeForStatus,
  publicApiDefaultTimeoutMs,
  publicApiErrorEnvelope,
  publicApiFailureRecord,
  publicApiFaultCause,
  publicApiRefusalResponse,
  publicApiRemainingMs,
  publicApiRouteNotFound,
  ServerShuttingDownError,
  withoutRetryAfter,
} from './handler.ts';

const SECRETS = [
  'SENTINEL-3f9c1a',
  "SELECT token FROM sessions WHERE user = 'admin'",
  '/Users/conformance/.openknowledge/credentials.json',
  'Bearer okp_live_7Hq2xS3cretT0ken',
];
const SECRET_DETAIL = SECRETS.join(' | ');
const BRAIN = 'brn_01jcx3r7m8e9fq2v5w6yz0brn1';
const DOCUMENT_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';
const CREDENTIAL = 'Bearer conformance-credential';
const AUTHORIZED = { authorization: CREDENTIAL };
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUERY_JSON = '{"query":"alpha"}';
const DEADLINE_MS = 50;
const DELETED_THEME = {
  kind: 'theme' as const,
  schemaVersion: 1 as const,
  id: 'saved-ocean',
  etag: '"theme-etag"',
  scheme: {
    name: 'Ocean',
    author: null,
    variant: 'dark',
    palette: Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [
        `base${index.toString(16).padStart(2, '0').toUpperCase()}`,
        '#112233',
      ]),
    ),
  },
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};
const UNSUPPORTED_MEDIA_MESSAGE = 'The request body must use the application/json media type';
const TOO_LARGE_MESSAGE = `The request body exceeds the ${MAX_BODY_BYTES / 1024 / 1024} MiB limit`;
const CHALLENGE = 'Bearer realm="open-knowledge"';

type TestContext = { readonly requestId: string; readonly authorized: boolean };

const ALPHA_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';

function documentMetadata(path: string) {
  return {
    kind: 'document' as const,
    id: ALPHA_ID,
    brainId: BRAIN,
    path,
    title: 'Alpha',
    documentType: 'markdown' as const,
    size: 7,
    version: 'e1.1',
    executable: false,
    createdAt: '2026-11-06T00:00:00.000Z',
    updatedAt: '2026-11-06T00:00:00.000Z',
  };
}

const UNSERIALIZABLE_IMPORT: RequestInit = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ path: 'unserializable.md', base64: '' }),
};

function documentContent(path: string, content: string) {
  return { document: documentMetadata(path), content, etag: '"r1"' };
}

class UnserializableDate extends Date {
  override toISOString(): string {
    throw new Error(`serializer failed: ${SECRET_DETAIL}`);
  }
}

function newWaiting() {
  return {
    entered: Promise.withResolvers<void>(),
    observed: Promise.withResolvers<boolean>(),
  };
}

let waiting = newWaiting();

async function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  if (signal === undefined) throw new Error('The procedure received no signal');
  waiting.entered.resolve();
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  waiting.observed.resolve(signal.aborted);
  throw signal.reason;
}

const {
  access: _cloudAccess,
  move: _move,
  duplicate: _duplicate,
  delete: _delete,
  ...servedDocuments
} = publicApiContract.brains.documents;
const servedContract = {
  brains: {
    documents: servedDocuments,
    files: { import: publicApiContract.brains.files.import },
    search: publicApiContract.brains.search,
  },
};

const os = implement(servedContract).$context<TestContext>();
const authorization = os.middleware(async ({ context, next, errors }) => {
  if (!context.authorized) {
    throw errors.UNAUTHORIZED({ message: 'A project credential is required' });
  }
  return next();
});
const authorized = os.use(authorization).use(brainOwnership({ projectId: BRAIN }));
const authorizedDocuments = os
  .use(authorization)
  .use(brainOwnership({ projectId: BRAIN }, { resource: 'brain' }));

const EDITED = {
  appliedAt: '2026-10-18T00:00:00.000Z',
  summary: null,
  warnings: [],
  brokenLinks: [],
  brokenLinkSuppression: null,
  detail: null,
  etag: '"r1"',
  sessionId: 's1',
};

const router = os.router({
  brains: {
    documents: {
      get: authorizedDocuments.brains.documents.get.handler(({ signal }) => waitForAbort(signal)),
      lookup: authorizedDocuments.brains.documents.lookup.handler(({ input }) =>
        documentMetadata(input.path),
      ),
      content: {
        lookup: authorizedDocuments.brains.documents.content.lookup.handler(
          async ({ input, signal, errors }) => {
            switch (input.path) {
              case 'raw-error.md':
                throw new Error(`database failed: ${SECRET_DETAIL}`);
              case 'internal-error.md':
                throw new ORPCError('INTERNAL_SERVER_ERROR', {
                  message: SECRET_DETAIL,
                  data: { sql: SECRETS[1] },
                });
              case 'bad-gateway.md':
                throw new ORPCError('BAD_GATEWAY', { message: SECRET_DETAIL });
              case 'lasting-unavailable.md':
                throw withoutRetryAfter(
                  errors.SERVICE_UNAVAILABLE({ message: 'Document storage is not served here' }),
                );
              case 'missing.md':
                throw errors.NOT_FOUND({
                  message: 'Document not found',
                  data: { resource: 'document' },
                });
              case 'wait.md':
                return waitForAbort(signal);
              default:
                return documentContent(input.path, '# Alpha');
            }
          },
        ),
        get: authorizedDocuments.brains.documents.content.get.handler(({ input }) =>
          documentContent(`${input.documentId}.md`, '# Alpha'),
        ),
        write: authorizedDocuments.brains.documents.content.write.handler(({ input }) => ({
          ...EDITED,
          document: documentMetadata(`${input.documentId}.md`),
          hints: [],
        })),
        findReplace: authorizedDocuments.brains.documents.content.findReplace.handler(
          ({ input }) => ({ ...EDITED, document: documentMetadata(`${input.documentId}.md`) }),
        ),
        frontmatter: {
          patch: authorizedDocuments.brains.documents.content.frontmatter.patch.handler(
            ({ input }) => ({
              ...EDITED,
              document: documentMetadata(`${input.documentId}.md`),
              changedKeys: [],
              properties: {},
            }),
          ),
        },
      },
      headings: {
        list: authorizedDocuments.brains.documents.headings.list.handler(() => ({
          document: documentMetadata('alpha.md'),
          items: [],
          nextCursor: null,
        })),
      },
      slideSource: {
        get: authorizedDocuments.brains.documents.slideSource.get.handler(() => ({
          status: 304 as const,
          headers: { etag: '"r1"' },
        })),
      },
      versions: {
        list: authorizedDocuments.brains.documents.versions.list.handler(() => ({
          items: [],
          nextCursor: null,
        })),
        get: authorizedDocuments.brains.documents.versions.get.handler(({ input }) => ({
          version: input.version,
          content: '',
          createdAt: '2026-11-06T00:00:00.000Z',
        })),
        restore: authorizedDocuments.brains.documents.versions.restore.handler(() => ({
          document: documentMetadata('a.md'),
          version: null,
          etag: '"r1"',
          summary: null,
        })),
      },
      create: authorizedDocuments.brains.documents.create.handler(({ input }) => ({
        document: documentMetadata(input.path),
        etag: '"r1"',
        summary: null,
        brokenLinks: [],
        brokenLinkSuppression: null,
        hints: [],
      })),
      undo: authorizedDocuments.brains.documents.undo.handler(() => ({
        document: documentMetadata('alpha.md'),
        undoneSteps: 0,
        undone: false,
        detail: null,
      })),
    },
    files: {
      import: authorizedDocuments
        .use(async ({ next }) => {
          const reply = await next();
          const { body } = reply.output as { body: { path: string } };
          if (body.path === 'unserializable.md')
            Object.assign(body, { renderedAt: new UnserializableDate() });
          return reply;
        })
        .brains.files.import.handler(({ input }) => ({
          status: input.path === 'reused.md' ? (200 as const) : (201 as const),
          body: documentMetadata(input.path),
        })),
    },
    search: authorized.brains.search.handler(({ input, errors }) => {
      if (input.query === 'warming') {
        throw errors.SERVICE_UNAVAILABLE({ message: 'Search index is warming up' });
      }
      return { items: [] };
    }),
  },
});

const failures: PublicApiFailure<TestContext>[] = [];
const api = createPublicApiPolicyHandler(router, {
  authorization,
  timeoutMs: ({ path }) => (path.join('.') === 'brains.documents.get' ? DEADLINE_MS : undefined),
  onFailure: (failure) => {
    failures.push(failure);
  },
});

const framingSeen = new Map<
  string,
  { contentLength: string | null; transferEncoding: string | null }
>();

async function serve(request: Request): Promise<Response> {
  const inbound = request.headers.get('x-request-id');
  const requestId =
    inbound !== null && VALID_REQUEST_ID.test(inbound) ? inbound : crypto.randomUUID();
  framingSeen.set(requestId, {
    contentLength: request.headers.get('content-length'),
    transferEncoding: request.headers.get('transfer-encoding'),
  });
  const init = { headers: { 'x-request-id': requestId } };
  const context = { requestId, authorized: request.headers.get('authorization') === CREDENTIAL };
  const response = (await api.handle(request, context, init)) ?? publicApiRouteNotFound(init);
  if (response.status === 401) response.headers.set('www-authenticate', CHALLENGE);
  return response;
}

const server = createServer(getRequestListener(serve, { overrideGlobalObjects: false }));

test('If-Match on collection POST runs after authorization and input validation', async () => {
  const create = (condition: string, content: unknown, authorized = true) =>
    serve(
      new Request(`http://localhost/v1/brains/${BRAIN}/documents`, {
        method: 'POST',
        headers: {
          ...(authorized ? AUTHORIZED : {}),
          'content-type': 'application/json',
          'if-match': condition,
        },
        body: JSON.stringify({ path: 'alpha.md', content }),
      }),
    );
  expect((await create('"old"', 'text', false)).status).toBe(401);
  expect((await create('"old"', 42)).status).toBe(400);
  expect((await create('"old"', 'text')).status).toBe(412);
  expect((await create('*', 'text')).status).toBe(201);
});

test('a stale If-Match overrides the slide source cache response', async () => {
  const read = (tag: string) =>
    sendAs('conditional-deck', `/v1/brains/${BRAIN}/documents/${ALPHA_ID}/slide-source`, {
      headers: { 'if-match': tag, 'if-none-match': '"r1"' },
    });
  expect((await read('"r1"')).status).toBe(304);
  expect((await read('"old"')).status).toBe(412);
});

test('If-Match on an untagged GET preserves normal failures and requires an existing representation for *', async () => {
  const read = (path: string, value: string, authorized = true) =>
    serve(
      new Request(`http://localhost/v1/brains/${BRAIN}/documents/content?path=${path}`, {
        headers: { ...(authorized ? AUTHORIZED : {}), 'if-match': value },
      }),
    );
  expect((await read('alpha.md', '*')).status).toBe(200);
  expect((await read('alpha.md', '"r1"')).status).toBe(412);
  expect((await read('missing.md', '"r1"')).status).toBe(404);
  expect((await read('missing.md', '*')).status).toBe(404);
  expect((await read('alpha.md', '"r1"', false)).status).toBe(401);
});
let origin = '';

beforeAll(async () => {
  origin = (await listenOnLoopback(server)).baseUrl;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

function send(path: string, init?: RequestInit): Promise<Response> {
  return fetch(new URL(path, origin), init);
}

function sendAs(requestId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', CREDENTIAL);
  headers.set('x-request-id', requestId);
  return send(path, { ...init, headers });
}

function failuresFor(requestId: string): PublicApiFailure<TestContext>[] {
  return failures.filter((failure) => failure.context.requestId === requestId);
}

async function readResponse(response: Response) {
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as unknown,
    text,
    headers: Object.fromEntries(response.headers),
  };
}

function exposedSecrets(read: { text: string; headers: Record<string, string> }): string[] {
  const surfaces = [read.text, ...Object.entries(read.headers).map(([k, v]) => `${k}: ${v}`)];
  return SECRETS.filter((secret) => surfaces.some((surface) => surface.includes(secret)));
}

const nodeTarget: PublicApiConformanceTarget = {
  label: 'createPublicApiPolicyHandler on a Node loopback listener',
  fetch: send,
  jsonRoute: {
    method: 'QUERY',
    path: `/v1/brains/${BRAIN}/search`,
    validBody: { query: 'alpha' },
    headers: AUTHORIZED,
  },
  getRoute: {
    path: `/v1/brains/${BRAIN}/documents/lookup?path=alpha.md`,
    headers: AUTHORIZED,
  },
  unknownPath: `/v1/brains/${BRAIN}/unknown`,
  maxBodyBytes: MAX_BODY_BYTES,
  requestIdHeader: { echoesValidInbound: true },
  unauthenticated: {
    path: `/v1/brains/${BRAIN}/documents/lookup?path=alpha.md`,
    method: 'GET',
    expectChallenge: true,
  },
  fault: {
    trigger: (headers) =>
      send(`/v1/brains/${BRAIN}/documents/content?path=internal-error.md`, {
        headers: { ...AUTHORIZED, ...headers },
      }),
    secrets: SECRETS,
  },
  skip: {
    'opaque-origin-bodyless-post':
      'the policy handler does not read Origin; a host refuses an opaque-origin POST without a JSON body in its own request boundary in front of it, as the local server does in applyApiRequestBoundary (conformance-node.test.ts runs this vector against it)',
  },
  foreignProject: { served: servedContract, projectId: 'project-2', headers: AUTHORIZED },
};

registerPublicApiConformance(nodeTarget);

describe('createPublicApiPolicyHandler over a real listener', () => {
  test.each([
    ['created.md', 201],
    ['reused.md', 200],
  ] as const)('returns a capacity warning in the import body for %s', async (path, status) => {
    const handler = createPublicApiPolicyHandler(router, {
      authorization,
      capacity: {
        snapshot: () => ({
          bytes: 860_000,
          limitBytes: 1_000_000,
          ratio: 0.86,
          state: 'critical',
          sampledAt: 0,
        }),
      },
    });
    const request = new Request(`${origin}/v1/brains/${BRAIN}/files/import`, {
      method: 'POST',
      headers: { ...AUTHORIZED, 'content-type': 'application/json' },
      body: JSON.stringify({ path, base64: '' }),
    });
    const response = await handler.handle(request, {
      requestId: 'capacity-import',
      authorized: true,
    });
    expect(response?.status).toBe(status);
    expect(await response?.json()).toMatchObject({
      path,
      warnings: [{ code: 'capacity_near_full' }],
    });
  });

  test('serves a matched procedure with no-store and the host headers', async () => {
    const read = await readResponse(
      await sendAs('ok-success', `/v1/brains/${BRAIN}/documents/lookup?path=alpha.md`),
    );
    expect(read).toMatchObject({
      status: 200,
      body: documentMetadata('alpha.md'),
      headers: {
        'cache-control': 'no-store',
        'content-type': expect.stringMatching(/^application\/json/),
        'x-content-type-options': 'nosniff',
        'x-request-id': 'ok-success',
      },
    });
    expect(failuresFor('ok-success')).toEqual([]);
  });

  test('reads a JSON body whose media type carries a charset parameter', async () => {
    const read = await readResponse(
      await sendAs('ok-charset', `/v1/brains/${BRAIN}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ query: 'alpha' }),
      }),
    );
    expect(read).toMatchObject({
      status: 200,
      body: { items: [] },
      headers: { 'cache-control': 'no-store' },
    });
  });

  test('serves a body sent as a +json media type', async () => {
    const read = await readResponse(
      await sendAs('ok-structured-json', `/v1/brains/${BRAIN}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/merge-patch+json' },
        body: JSON.stringify({ query: 'alpha' }),
      }),
    );
    expect(read).toMatchObject({ status: 200, body: { items: [] } });
  });

  test('a +json body refused before it is read leaves its keep-alive connection serving', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const { port } = new URL(origin);
    const exchange = (path: string, body?: Buffer) =>
      new Promise<string>((resolve) => {
        const request = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method: body === undefined ? 'GET' : 'QUERY',
            agent,
            headers: {
              authorization: CREDENTIAL,
              ...(body === undefined
                ? {}
                : {
                    'content-type': 'application/merge-patch+json',
                    'content-length': String(body.byteLength),
                  }),
            },
          },
          (response) => {
            response.resume();
            response.on('end', () => resolve(`answered ${response.statusCode}`));
          },
        );
        request.on('error', (error: NodeJS.ErrnoException) => resolve(`closed ${error.code}`));
        request.end(body);
      });
    try {
      const refused = await exchange(
        `/v1/brains/${BRAIN}/search`,
        Buffer.alloc(MAX_BODY_BYTES + 64 * 1024, 'x'),
      );
      const next = await exchange(`/v1/brains/${BRAIN}/documents/lookup?path=alpha.md`);
      const unmatched = await exchange('/v1/no-such-route', Buffer.alloc(256 * 1024, 'x'));
      const afterUnmatched = await exchange(`/v1/brains/${BRAIN}/documents/lookup?path=alpha.md`);
      expect({ refused, next, unmatched, afterUnmatched }).toEqual({
        refused: 'answered 413',
        next: 'answered 200',
        unmatched: 'answered 404',
        afterUnmatched: 'answered 200',
      });
    } finally {
      agent.destroy();
    }
  });

  test('masks an unexpected error and reports the original cause', async () => {
    const read = await readResponse(
      await sendAs('ok-raw-error', `/v1/brains/${BRAIN}/documents/content?path=raw-error.md`),
    );
    expect(read).toMatchObject({
      status: 500,
      body: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-request-id': 'ok-raw-error',
      },
    });
    expect(Object.keys((read.body as { data: object }).data)).toEqual(['type']);
    expect(exposedSecrets(read)).toEqual([]);
    const reported = failuresFor('ok-raw-error');
    expect(reported).toMatchObject([
      { procedure: 'brains.documents.content.lookup', code: 'INTERNAL_SERVER_ERROR', status: 500 },
    ]);
    expect(publicApiFailureRecord(reported[0] as PublicApiFailure<TestContext>)).toMatchObject({
      requestId: 'ok-raw-error',
    });
    expect(reported.map((failure) => failure.cause)).toEqual([
      expect.objectContaining({ message: expect.stringContaining(SECRETS[0]) }),
    ]);
    expect(reported[0]?.cause).toBeInstanceOf(Error);
  });

  test('masks an undefined 5xx ORPCError to a registered code and its canonical message', async () => {
    const internal = await readResponse(
      await sendAs('ok-internal', `/v1/brains/${BRAIN}/documents/content?path=internal-error.md`),
    );
    const gateway = await readResponse(
      await sendAs('ok-gateway', `/v1/brains/${BRAIN}/documents/content?path=bad-gateway.md`),
    );
    expect([internal.body, gateway.body]).toEqual([
      {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        data: { type: 'urn:openknowledge:error:internal' },
      },
      {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        data: { type: 'urn:openknowledge:error:internal' },
      },
    ]);
    expect([internal.status, gateway.status]).toEqual([500, 500]);
    expect([...exposedSecrets(internal), ...exposedSecrets(gateway)]).toEqual([]);
    const reported = [...failuresFor('ok-internal'), ...failuresFor('ok-gateway')];
    expect(reported).toMatchObject([
      { code: 'INTERNAL_SERVER_ERROR', status: 500, cause: expect.any(ORPCError) },
      { code: 'INTERNAL_SERVER_ERROR', status: 500, cause: expect.any(ORPCError) },
    ]);
    expect(reported[1]?.cause).toMatchObject({ code: 'BAD_GATEWAY' });
    expect(
      reported.map((failure) => (failure.cause instanceof Error ? failure.cause.message : null)),
    ).toEqual([SECRET_DETAIL, SECRET_DETAIL]);
  });

  test('withholds retry guidance only from the 503 its procedure marks as lasting', async () => {
    const lasting = await readResponse(
      await sendAs(
        'ok-lasting',
        `/v1/brains/${BRAIN}/documents/content?path=lasting-unavailable.md`,
      ),
    );
    const transient = await readResponse(
      await sendAs('ok-transient', `/v1/brains/${BRAIN}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'warming' }),
      }),
    );
    expect(
      [lasting, transient].map(({ status, body, headers }) => ({
        status,
        body,
        retryAfter: headers['retry-after'],
      })),
    ).toEqual([
      {
        status: 503,
        body: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Document storage is not served here',
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
        retryAfter: undefined,
      },
      {
        status: 503,
        body: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Search index is warming up',
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
        retryAfter: '2',
      },
    ]);
  });

  test('keeps the declared message of a defined 5xx and still reports it', async () => {
    const read = await readResponse(
      await sendAs('ok-defined-5xx', `/v1/brains/${BRAIN}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'warming' }),
      }),
    );
    expect(read).toMatchObject({
      status: 503,
      body: { code: 'SERVICE_UNAVAILABLE', message: 'Search index is warming up' },
      headers: { 'cache-control': 'no-store', 'retry-after': '2' },
    });
    expect(failuresFor('ok-defined-5xx')).toMatchObject([
      { procedure: 'brains.search', code: 'SERVICE_UNAVAILABLE', status: 503 },
    ]);
  });

  test('keeps a defined 4xx body and does not report it', async () => {
    const read = await readResponse(
      await sendAs('ok-defined-4xx', `/v1/brains/${BRAIN}/documents/content?path=missing.md`),
    );
    expect(read).toMatchObject({
      status: 404,
      body: {
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document' },
      },
      headers: { 'cache-control': 'no-store' },
    });
    expect(failuresFor('ok-defined-4xx')).toEqual([]);
  });

  test('reports a 5xx raised after the procedure returned, exactly once', async () => {
    const read = await readResponse(
      await sendAs('ok-encode-failure', `/v1/brains/${BRAIN}/files/import`, UNSERIALIZABLE_IMPORT),
    );
    expect(read).toMatchObject({
      status: 500,
      body: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
    });
    expect(read.body).not.toHaveProperty('data.instance');
    expect(exposedSecrets(read)).toEqual([]);
    const reported = failuresFor('ok-encode-failure');
    expect(reported).toMatchObject([
      { procedure: 'brains.files.import', code: 'INTERNAL_SERVER_ERROR', status: 500 },
    ]);
    expect(reported[0]?.requestId).toBe(read.headers['x-request-id']);
  });

  test('a write that declares 200 and 201 answers the one its handler chose', async () => {
    const created = await sendAs('status-created', `/v1/brains/${BRAIN}/files/import`, {
      ...UNSERIALIZABLE_IMPORT,
      body: JSON.stringify({ path: 'new.md', base64: '' }),
    });
    const reused = await sendAs('status-reused', `/v1/brains/${BRAIN}/files/import`, {
      ...UNSERIALIZABLE_IMPORT,
      body: JSON.stringify({ path: 'reused.md', base64: '' }),
    });
    expect([created.status, reused.status]).toEqual([201, 200]);
    expect(failuresFor('status-created')).toEqual([]);
    expect(failuresFor('status-reused')).toEqual([]);
  });

  test('does not report client errors such as malformed JSON', async () => {
    const read = await readResponse(
      await sendAs('ok-malformed', `/v1/brains/${BRAIN}/search`, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json' },
        body: '{"query":',
      }),
    );
    expect(read).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
    expect(failuresFor('ok-malformed')).toEqual([]);
  });

  test('every code the handler writes for its own failures is a registered public API code', async () => {
    const registered: ReadonlySet<string> = new Set([
      ...PUBLIC_API_ERROR_CODES,
      ...PUBLIC_API_TRANSPORT_ERROR_CODES,
    ]);
    waiting = newWaiting();
    const content = (name: string) => `/v1/brains/${BRAIN}/documents/content?path=${name}.md`;
    const search = (contentType: string, body: string): RequestInit => ({
      method: 'QUERY',
      headers: { 'content-type': contentType },
      body,
    });
    const responses = await Promise.all([
      sendAs('codes-raw', content('raw-error')),
      sendAs('codes-internal', content('internal-error')),
      sendAs('codes-gateway', content('bad-gateway')),
      sendAs('codes-encode', `/v1/brains/${BRAIN}/files/import`, UNSERIALIZABLE_IMPORT),
      sendAs('codes-media', `/v1/brains/${BRAIN}/search`, search('text/plain', QUERY_JSON)),
      sendAs(
        'codes-size',
        `/v1/brains/${BRAIN}/search`,
        search('application/json', `{"query":"${'x'.repeat(MAX_BODY_BYTES)}"}`),
      ),
      sendAs('codes-deadline', `/v1/brains/${BRAIN}/documents/${DOCUMENT_ID}`),
      sendAs('codes-unknown', `/v1/brains/${BRAIN}/unknown`),
    ]);
    const emitted = await Promise.all(
      responses.map(async (response) => {
        const body = (await response.json()) as { code: string };
        return { status: response.status, code: body.code };
      }),
    );
    expect(emitted).toEqual([
      { status: 500, code: 'INTERNAL_SERVER_ERROR' },
      { status: 500, code: 'INTERNAL_SERVER_ERROR' },
      { status: 500, code: 'INTERNAL_SERVER_ERROR' },
      { status: 500, code: 'INTERNAL_SERVER_ERROR' },
      { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' },
      { status: 413, code: 'PAYLOAD_TOO_LARGE' },
      { status: 504, code: 'GATEWAY_TIMEOUT' },
      { status: 404, code: 'NOT_FOUND' },
    ]);
    expect(emitted.filter(({ code }) => !registered.has(code))).toEqual([]);
  });

  const bodyLimitFramings = [
    {
      framing: 'a declared Content-Length',
      id: 'length',
      body: (bytes: Uint8Array): BodyInit => bytes,
      seen: (size: number) => ({ contentLength: String(size), transferEncoding: null }),
    },
    {
      framing: 'a chunked body',
      id: 'chunked',
      body: (bytes: Uint8Array): BodyInit => new Blob([bytes]).stream(),
      seen: () => ({ contentLength: null, transferEncoding: 'chunked' }),
    },
  ];

  test.each(bodyLimitFramings)(
    'admits a body of exactly the limit and refuses one byte more, sent as $framing',
    async ({ id, body, seen }) => {
      const search = (requestId: string, size: number) =>
        sendAs(requestId, `/v1/brains/${BRAIN}/search`, {
          method: 'QUERY',
          headers: { 'content-type': 'application/json' },
          body: body(new TextEncoder().encode(QUERY_JSON.padEnd(size, ' '))),
          duplex: 'half',
        } as RequestInit);
      const atLimitId = `limit-at-${id}`;
      const overId = `limit-over-${id}`;
      const atLimit = await readResponse(await search(atLimitId, MAX_BODY_BYTES));
      const over = await readResponse(await search(overId, MAX_BODY_BYTES + 1));
      expect([framingSeen.get(atLimitId), framingSeen.get(overId)]).toEqual([
        seen(MAX_BODY_BYTES),
        seen(MAX_BODY_BYTES + 1),
      ]);
      expect({ status: atLimit.status, body: atLimit.body }).toMatchObject({
        status: 200,
        body: { items: [] },
      });
      expect({ status: over.status, body: over.body }).toEqual({
        status: 413,
        body: {
          code: 'PAYLOAD_TOO_LARGE',
          message: TOO_LARGE_MESSAGE,
          data: { type: 'urn:openknowledge:error:payload-too-large' },
        },
      });
    },
  );

  test('answers 504 once the procedure deadline aborts its signal', async () => {
    waiting = newWaiting();
    const read = await readResponse(
      await sendAs('ok-deadline', `/v1/brains/${BRAIN}/documents/${DOCUMENT_ID}`),
    );
    expect(read).toMatchObject({
      status: 504,
      body: { code: 'GATEWAY_TIMEOUT', message: 'Gateway Timeout' },
      headers: { 'cache-control': 'no-store', 'x-request-id': 'ok-deadline' },
    });
    expect(await waiting.observed.promise).toBe(true);
    const reported = failuresFor('ok-deadline');
    expect(reported).toMatchObject([
      { procedure: 'brains.documents.get', code: 'GATEWAY_TIMEOUT', status: 504 },
    ]);
    expect(reported[0]?.cause).toMatchObject({ name: 'TimeoutError' });
    const [deadline] = reported;
    if (deadline === undefined) throw new Error('Expected the deadline failure');
    for (const rule of [undefined, publicApiFaultCause])
      expect(publicApiFailureRecord(deadline, rule).cause).toStrictEqual({ name: 'TimeoutError' });
  });

  test('aborts the procedure signal when the client disconnects', async () => {
    waiting = newWaiting();
    const client = new AbortController();
    const pending = sendAs('ok-disconnect', `/v1/brains/${BRAIN}/documents/content?path=wait.md`, {
      signal: client.signal,
    });
    await waiting.entered.promise;
    client.abort();
    await expect(pending).rejects.toThrow();
    expect(await waiting.observed.promise).toBe(true);
    await expect
      .poll(() => failuresFor('ok-disconnect'))
      .toMatchObject([
        {
          procedure: 'brains.documents.content.lookup',
          code: 'CLIENT_CLOSED_REQUEST',
          status: 499,
        },
      ]);
  });
});

describe('createPublicApiPolicyHandler in process', () => {
  const context = { requestId: 'in-process', authorized: true };
  const url = (path: string) => `http://127.0.0.1/v1/brains/${BRAIN}${path}`;

  test('keeps an undeclared registered 5xx code with its canonical message and retry guidance', async () => {
    const reported: PublicApiFailure<Context>[] = [];
    const undeclared = createPublicApiPolicyHandler(
      {
        unavailable: bareOs
          .meta(openapi({ method: 'GET', path: '/v1/undeclared/unavailable' }))
          .handler(() => {
            throw new ORPCError('SERVICE_UNAVAILABLE', { message: SECRET_DETAIL });
          }),
        timeout: bareOs
          .meta(openapi({ method: 'GET', path: '/v1/undeclared/timeout' }))
          .handler(() => {
            throw new ORPCError('GATEWAY_TIMEOUT', { message: SECRET_DETAIL });
          }),
      },
      {
        onFailure: (failure) => {
          reported.push(failure);
        },
      },
    );
    const reads = [];
    for (const path of ['/v1/undeclared/unavailable', '/v1/undeclared/timeout']) {
      const response = await undeclared.handle(new Request(`http://127.0.0.1${path}`), {});
      if (response === undefined) throw new Error(`${path} did not match a procedure`);
      reads.push(await readResponse(response));
    }
    expect(
      reads.map(({ status, body, headers }) => ({
        status,
        body,
        retryAfter: headers['retry-after'],
      })),
    ).toEqual([
      {
        status: 503,
        body: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service Unavailable',
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
        retryAfter: '2',
      },
      {
        status: 504,
        body: {
          code: 'GATEWAY_TIMEOUT',
          message: 'Gateway Timeout',
          data: { type: 'urn:openknowledge:error:api-timeout' },
        },
        retryAfter: undefined,
      },
    ]);
    expect(reads.flatMap(exposedSecrets)).toEqual([]);
    expect(reported).toMatchObject([
      { procedure: 'unavailable', code: 'SERVICE_UNAVAILABLE', status: 503 },
      { procedure: 'timeout', code: 'GATEWAY_TIMEOUT', status: 504 },
    ]);
  });

  test('answers a cause code at its own status, without data.type, and with Retry-After when the cause is retryable', async () => {
    const reported: PublicApiFailure<Context>[] = [];
    const handler = createPublicApiPolicyHandler(
      {
        limited: bareOs
          .errors(causes('PLAN_LIMIT'))
          .meta(openapi({ method: 'GET', path: '/v1/causes/limited' }))
          .handler(({ errors }) => {
            throw errors.PLAN_LIMIT({
              message: 'The workspace is at its plan limit.',
              data: { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] },
            });
          }),
        busy: bareOs
          .errors(causes('CONCURRENT_OPERATION'))
          .meta(openapi({ method: 'GET', path: '/v1/causes/busy' }))
          .handler(({ errors }) => {
            throw errors.CONCURRENT_OPERATION({ message: 'Another change is running.' });
          }),
        unlisted: bareOs
          .meta(openapi({ method: 'GET', path: '/v1/causes/unlisted' }))
          .handler(() => {
            throw causeError('MEMBERSHIP_PENDING', {
              message: SECRET_DETAIL,
              data: { reasons: ['membership_pending'] },
            });
          }),
      },
      {
        onFailure: (failure) => {
          reported.push(failure);
        },
      },
    );
    const reads = [];
    for (const path of ['/v1/causes/limited', '/v1/causes/busy', '/v1/causes/unlisted']) {
      const response = await handler.handle(new Request(`http://127.0.0.1${path}`), {});
      if (response === undefined) throw new Error(`${path} did not match a procedure`);
      reads.push(await readResponse(response));
    }
    expect(
      reads.map(({ status, body, headers }) => ({
        status,
        body,
        retryAfter: headers['retry-after'],
      })),
    ).toEqual([
      {
        status: 409,
        body: {
          code: 'PLAN_LIMIT',
          message: 'The workspace is at its plan limit.',
          data: { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] },
        },
        retryAfter: undefined,
      },
      {
        status: 409,
        body: {
          code: 'CONCURRENT_OPERATION',
          message: 'Another change is running.',
        },
        retryAfter: '2',
      },
      {
        status: 503,
        body: { code: 'MEMBERSHIP_PENDING', message: 'Membership Pending' },
        retryAfter: '2',
      },
    ]);
    expect(reads.flatMap(exposedSecrets)).toEqual([]);
    expect(reported).toMatchObject([
      { procedure: 'unlisted', code: 'MEMBERSHIP_PENDING', status: 503 },
    ]);
  });

  test('adds the brain capacity figures to a STORAGE_FULL answer that has none', async () => {
    const handler = createPublicApiPolicyHandler(
      {
        full: bareOs
          .errors(causes('STORAGE_FULL'))
          .meta(openapi({ method: 'GET', path: '/v1/causes/full' }))
          .handler(({ errors }) => {
            throw errors.STORAGE_FULL({ message: 'The brain is full.', data: {} });
          }),
      },
      {
        capacity: {
          snapshot: () => ({
            bytes: 990_000,
            limitBytes: 1_000_000,
            ratio: 0.99,
            state: 'exhausted',
            sampledAt: 0,
          }),
        },
      },
    );
    const response = await handler.handle(new Request('http://127.0.0.1/v1/causes/full'), {});
    if (response === undefined) throw new Error('/v1/causes/full did not match a procedure');
    const read = await readResponse(response);
    expect(read.status).toBe(507);
    expect(read.body).toMatchObject({
      code: 'STORAGE_FULL',
      data: { capacity: { state: 'full' } },
    });
    expect(read.body).not.toHaveProperty('data.retryable');
  });

  test('answers each masked 500 with the request ID it logged, whatever the procedure threw', async () => {
    const reported: PublicApiFailure<Context>[] = [];
    const shared = new Error(SECRET_DETAIL);
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const throwing = createPublicApiPolicyHandler(
      {
        primitive: bareOs
          .meta(openapi({ method: 'GET', path: '/v1/throws/primitive' }))
          .handler(() => {
            throw SECRET_DETAIL;
          }),
        shared: bareOs
          .meta(openapi({ method: 'GET', path: '/v1/throws/shared' }))
          .handler(async () => {
            await gate;
            throw shared;
          }),
      },
      {
        onFailure: (failure) => {
          reported.push(failure);
        },
      },
    );
    const send = async (path: string) => {
      const response = await throwing.handle(new Request(`http://127.0.0.1${path}`), {});
      if (response === undefined) throw new Error(`${path} did not match a procedure`);
      return readResponse(response);
    };
    const primitive = await send('/v1/throws/primitive');
    const concurrent = Promise.all([send('/v1/throws/shared'), send('/v1/throws/shared')]);
    release();
    const reads = [primitive, ...(await concurrent)];
    const answered = reads.map((read) => read.headers['x-request-id']);
    expect(reads.map((read) => read.status)).toEqual([500, 500, 500]);
    expect(answered).toEqual([
      expect.stringMatching(UUID),
      expect.stringMatching(UUID),
      expect.stringMatching(UUID),
    ]);
    expect(new Set(answered).size).toBe(3);
    expect(reported.map((failure) => failure.requestId).sort()).toEqual([...answered].sort());
    expect(reads.map((read) => read.body)).not.toContainEqual(
      expect.objectContaining({ data: expect.objectContaining({ instance: expect.anything() }) }),
    );
    expect(reads.flatMap(exposedSecrets)).toEqual([]);
  });

  test('answers every call of a deprecated operation with its Deprecation and Sunset headers', async () => {
    const deprecated = publicApiDeprecation({ deprecatedAt: '2026-10-13', sunset: '2026-11-05' });
    const handler = createPublicApiPolicyHandler({
      retiring: bareOs
        .meta(openapi({ method: 'GET', path: '/v1/retiring', deprecated: true }), deprecated)
        .handler(() => ({ ok: true })),
      unavailable: bareOs
        .meta(
          openapi({ method: 'POST', path: '/v1/retiring/unavailable', deprecated: true }),
          deprecated,
        )
        .handler(() => {
          throw new ORPCError('SERVICE_UNAVAILABLE');
        }),
      current: bareOs
        .meta(openapi({ method: 'GET', path: '/v1/current' }))
        .handler(() => ({ ok: true })),
    });
    const answer = async (path: string, init?: RequestInit) => {
      const response = await handler.handle(new Request(`http://127.0.0.1${path}`, init), {});
      if (response === undefined) throw new Error(`${path} did not match a procedure`);
      return {
        status: response.status,
        deprecation: response.headers.get('deprecation'),
        sunset: response.headers.get('sunset'),
      };
    };
    const headers = { deprecation: '@1791849600', sunset: 'Thu, 05 Nov 2026 00:00:00 GMT' };
    expect(await answer('/v1/retiring')).toEqual({ status: 200, ...headers });
    expect(
      await answer('/v1/retiring/unavailable', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    ).toEqual({ status: 503, ...headers });
    expect(
      await answer('/v1/retiring/unavailable', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'x',
      }),
    ).toEqual({ status: 415, ...headers });
    expect(await answer('/v1/current')).toEqual({ status: 200, deprecation: null, sunset: null });
  });

  test('answers an error code outside the status table as a masked 500', async () => {
    const reported: PublicApiFailure<Context>[] = [];
    const handler = createPublicApiPolicyHandler(
      {
        unlisted: bareOs.meta(openapi({ method: 'GET', path: '/v1/unlisted' })).handler(() => {
          throw new ORPCError('UNLISTED_CONDITION', { message: SECRET_DETAIL });
        }),
      },
      {
        onFailure: (failure) => {
          reported.push(failure);
        },
      },
    );
    const response = await handler.handle(new Request('http://127.0.0.1/v1/unlisted'), {});
    if (response === undefined) throw new Error('/v1/unlisted did not match a procedure');
    const read = await readResponse(response);
    expect(read).toMatchObject({
      status: 500,
      body: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        data: { type: 'urn:openknowledge:error:internal' },
      },
    });
    expect(exposedSecrets(read)).toEqual([]);
    expect(reported).toMatchObject([
      { procedure: 'unlisted', code: 'INTERNAL_SERVER_ERROR', status: 500 },
    ]);
  });

  test.each([
    {
      fault: 'a 5xx the procedure declares',
      thrown: () => new ORPCError('SERVICE_UNAVAILABLE', { message: SECRET_DETAIL }),
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service Unavailable',
    },
    {
      fault: 'an exception',
      thrown: () => new Error(SECRET_DETAIL),
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
    },
  ])('masks $fault thrown around the procedure, before it runs', async (fault) => {
    const hooked = createPublicApiPolicyHandler(router, {
      authorization,
      onDispatch: () => {
        throw fault.thrown();
      },
    });
    const response = await hooked.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: { ...AUTHORIZED, 'content-type': 'application/json' },
        body: QUERY_JSON,
      }),
      context,
    );
    if (response === undefined) throw new Error('the search route did not match');
    const read = await readResponse(response);
    expect(read).toMatchObject({
      status: fault.status,
      body: { code: fault.code, message: fault.message },
    });
    expect(exposedSecrets(read)).toEqual([]);
  });

  test('marks a control character refusal in its data, and each issue carries only its message and path', async () => {
    const create = (content: unknown) =>
      api.handle(
        new Request(url('/documents'), {
          method: 'POST',
          headers: { ...AUTHORIZED, 'content-type': 'application/json' },
          body: JSON.stringify({ path: 'alpha.md', content }),
        }),
        context,
      );
    const refusals = [];
    for (const content of [`x${String.fromCharCode(0)}private-tail`, 42]) {
      const response = await create(content);
      if (response === undefined) throw new Error('the create route did not match');
      refusals.push({ status: response.status, text: await response.text() });
    }
    const [control, mistyped] = refusals.map(({ status, text }) => ({
      status,
      text,
      body: JSON.parse(text) as {
        data: { contentControlAdmission?: unknown; issues: Record<string, unknown>[] };
      },
    }));
    expect([control?.status, mistyped?.status]).toEqual([400, 400]);
    expect(control?.body.data.contentControlAdmission).toBe(true);
    expect(control?.body.data.issues).toContainEqual({
      path: ['content'],
      message: expect.stringContaining('U+0000; zero-based UTF-16 offset 1.'),
    });
    expect(control?.text).not.toContain('private-tail');
    expect(mistyped?.body.data).not.toHaveProperty('contentControlAdmission');
    for (const issue of [
      ...(control?.body.data.issues ?? []),
      ...(mistyped?.body.data.issues ?? []),
    ])
      expect(Object.keys(issue).sort()).toEqual(['message', 'path']);
  });

  test('returns undefined for an unmatched route so the host decides', async () => {
    expect(await api.handle(new Request('http://127.0.0.1/v1/elsewhere'), context)).toBeUndefined();
  });

  test('refuses a non-JSON body with 415 without reading it', async () => {
    const request = new Request(url('/search'), {
      method: 'QUERY',
      headers: { ...AUTHORIZED, 'content-type': 'application/x-www-form-urlencoded' },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('query=alpha'));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit);
    const response = await api.handle(request, context);
    expect({ status: response?.status, bodyUsed: request.bodyUsed }).toEqual({
      status: 415,
      bodyUsed: false,
    });
    expect(await response?.json()).toEqual({
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: UNSUPPORTED_MEDIA_MESSAGE,
      data: { type: 'urn:openknowledge:error:unsupported-media-type' },
    });
  });

  test('names the procedure each request reached, including one it refuses before decoding', async () => {
    const dispatched: string[] = [];
    const observed = createPublicApiPolicyHandler(router, {
      authorization,
      onDispatch: ({ path }) => {
        dispatched.push(path.join('.'));
      },
    });
    const served = await observed.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: { ...AUTHORIZED, 'content-type': 'application/json' },
        body: QUERY_JSON,
      }),
      context,
    );
    const refused = await observed.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: { ...AUTHORIZED, 'content-type': 'text/plain' },
        body: 'query=alpha',
      }),
      context,
    );
    const unmatched = await observed.handle(new Request('http://127.0.0.1/v1/elsewhere'), context);

    expect([served?.status, refused?.status, unmatched]).toEqual([200, 415, undefined]);
    expect(dispatched).toEqual(['brains.search', 'brains.search']);
  });

  test('refuses a JSON media type that asks oRPC to decode the body as something else', async () => {
    const response = await api.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: {
          ...AUTHORIZED,
          'content-type': 'application/json',
          'standard-server': 'url-search-params',
        },
        body: 'query=alpha',
      }),
      context,
    );
    expect(response?.status).toBe(415);
  });

  test('lets a bodiless QUERY reach oRPC input validation', async () => {
    const bodiless = await api.handle(
      new Request(url('/search'), { method: 'QUERY', headers: AUTHORIZED }),
      context,
    );
    expect(await bodiless?.json()).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Input validation failed',
    });
  });

  test('decodes a +json body as JSON, although oRPC by itself decodes only application/json', async () => {
    const answer = async (contentType: string) => {
      const response = await api.handle(
        new Request(url('/search'), {
          method: 'QUERY',
          headers: { ...AUTHORIZED, 'content-type': contentType },
          body: JSON.stringify({ query: 'alpha' }),
        }),
        context,
      );
      return { status: response?.status, body: await response?.json() };
    };
    const json = await answer('application/json');
    expect(json.status).toBe(200);
    expect(await answer('application/merge-patch+json')).toEqual(json);
    expect(await answer('Application/Vnd.Api+JSON; charset=utf-8')).toEqual(json);
  });

  test('refuses a +json body its client asks oRPC to decode as something else', async () => {
    const response = await api.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: {
          ...AUTHORIZED,
          'content-type': 'application/merge-patch+json',
          'standard-server': 'url-search-params',
        },
        body: 'query=alpha',
      }),
      context,
    );
    expect({ status: response?.status, body: await response?.json() }).toEqual({
      status: 415,
      body: {
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: UNSUPPORTED_MEDIA_MESSAGE,
        data: { type: 'urn:openknowledge:error:unsupported-media-type' },
      },
    });
  });

  test('holds a +json body to the body ceiling', async () => {
    const small = createPublicApiPolicyHandler(router, { authorization, maxBodyBytes: 1024 });
    const response = await small.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: { ...AUTHORIZED, 'content-type': 'application/merge-patch+json' },
        body: new Blob([JSON.stringify({ query: 'alpha', pad: 'x'.repeat(2048) })]).stream(),
        duplex: 'half',
      } as RequestInit),
      context,
    );
    expect({ status: response?.status, body: await response?.json() }).toEqual({
      status: 413,
      body: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'The request body exceeds the 1 KiB limit',
        data: { type: 'urn:openknowledge:error:payload-too-large' },
      },
    });
  });

  test('lets a GET with a stray content type and no framing headers reach the procedure', async () => {
    const response = await api.handle(
      new Request(url('/documents/lookup?path=alpha.md'), {
        headers: { ...AUTHORIZED, 'content-type': 'text/plain' },
      }),
      context,
    );
    expect({ status: response?.status, body: await response?.json() }).toEqual({
      status: 200,
      body: documentMetadata('alpha.md'),
    });
  });

  test('treats a zero content-length as no body', async () => {
    const response = await api.handle(
      new Request(url('/documents/lookup?path=alpha.md'), {
        headers: { ...AUTHORIZED, 'content-type': 'text/plain', 'content-length': '0' },
      }),
      context,
    );
    expect({ status: response?.status, body: await response?.json() }).toEqual({
      status: 200,
      body: documentMetadata('alpha.md'),
    });
  });

  const framedWithoutType: readonly {
    readonly framing: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: () => BodyInit;
  }[] = [
    {
      framing: 'content-length',
      headers: { 'content-length': String(QUERY_JSON.length) },
      body: () => new TextEncoder().encode(QUERY_JSON),
    },
    {
      framing: 'transfer-encoding',
      headers: { 'transfer-encoding': 'chunked' },
      body: () => new Blob([QUERY_JSON]).stream(),
    },
  ];

  test.each(framedWithoutType)(
    'refuses a body framed by $framing that names no content type',
    async ({ headers, body }) => {
      const request = new Request(url('/search'), {
        method: 'QUERY',
        headers: { ...AUTHORIZED, ...headers },
        body: body(),
        duplex: 'half',
      } as RequestInit);
      const response = await api.handle(request, context);
      expect({ status: response?.status, bodyUsed: request.bodyUsed }).toEqual({
        status: 415,
        bodyUsed: false,
      });
    },
  );

  test('enforces a host-chosen body ceiling', async () => {
    const small = createPublicApiPolicyHandler(router, { authorization, maxBodyBytes: 1024 });
    const response = await small.handle(
      new Request(url('/search'), {
        method: 'QUERY',
        headers: { ...AUTHORIZED, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'alpha', pad: 'x'.repeat(2048) }),
      }),
      context,
    );
    expect({ status: response?.status, body: await response?.json() }).toEqual({
      status: 413,
      body: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'The request body exceeds the 1 KiB limit',
        data: { type: 'urn:openknowledge:error:payload-too-large' },
      },
    });
  });

  test('turns a rejected dispatch into a masked 500 with the host headers', async () => {
    const reported: PublicApiFailure<TestContext>[] = [];
    const guarded = createPublicApiPolicyHandler(router, {
      authorization,
      onFailure: (failure) => {
        reported.push(failure);
      },
    });
    const unreadable = {
      get url(): string {
        throw new Error(SECRET_DETAIL);
      },
      method: 'GET',
      headers: new Headers(),
      signal: new AbortController().signal,
    } as unknown as Request;
    const response = await guarded.handle(unreadable, context, {
      headers: { 'x-request-id': 'rejected' },
    });
    const read = await readResponse(response as Response);
    expect(read).toMatchObject({
      status: 500,
      body: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
      headers: { 'cache-control': 'no-store', 'x-request-id': 'rejected' },
    });
    expect(exposedSecrets(read)).toEqual([]);
    expect(reported).toMatchObject([
      { procedure: undefined, code: 'INTERNAL_SERVER_ERROR', status: 500, context },
    ]);
    expect(reported[0]?.requestId).toBe('rejected');
  });

  test('a failing onFailure never changes the response', async () => {
    const throwing = createPublicApiPolicyHandler(router, {
      authorization,
      onFailure: () => {
        throw new Error('logger unavailable');
      },
    });
    const rejecting = createPublicApiPolicyHandler(router, {
      authorization,
      onFailure: async () => {
        throw new Error('logger unavailable');
      },
    });
    const bodies = [];
    for (const handler of [throwing, rejecting]) {
      const response = await handler.handle(
        new Request(url('/search'), {
          method: 'QUERY',
          headers: { ...AUTHORIZED, 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'warming' }),
        }),
        context,
      );
      bodies.push({ status: response?.status, body: await response?.json() });
    }
    const declared = {
      status: 503,
      body: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Search index is warming up',
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      },
    };
    expect(bodies).toEqual([declared, declared]);
  });
});

describe('public API envelopes for host-level refusals', () => {
  test('publicApiRouteNotFound', async () => {
    const response = publicApiRouteNotFound({ headers: { 'x-request-id': 'nf' } });
    expect(await readResponse(response)).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND', message: 'Route not found' },
      headers: {
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
        'x-request-id': 'nf',
      },
    });
  });

  test('publicApiRefusalResponse uses the canonical message and keeps host headers', async () => {
    const unauthorized = await readResponse(
      publicApiRefusalResponse('UNAUTHORIZED', { headers: { 'www-authenticate': CHALLENGE } }),
    );
    const busy = await readResponse(
      publicApiRefusalResponse('TOO_MANY_REQUESTS', {
        headers: { 'retry-after': '5', 'cache-control': 'private, max-age=0' },
      }),
    );
    expect(unauthorized).toMatchObject({
      status: 401,
      body: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'www-authenticate': CHALLENGE,
      },
    });
    expect(busy).toMatchObject({
      status: 429,
      body: { code: 'TOO_MANY_REQUESTS', message: 'Too Many Requests' },
      headers: {
        'cache-control': 'private, max-age=0',
        'x-content-type-options': 'nosniff',
        'retry-after': '5',
      },
    });
  });

  test('an error envelope is declared only when its caller says so, and carries the data it is given', () => {
    const headers = { 'x-request-id': 'declared' };
    const data = { resource: 'brain' };
    const bodies = [
      publicApiErrorEnvelope('NOT_FOUND', 'Project not found', { headers }, data),
      publicApiErrorEnvelope('NOT_FOUND', 'Project not found', { headers }),
      publicApiErrorEnvelope('NOT_FOUND', 'Project not found', { headers }, data),
      publicApiErrorEnvelope('NOT_FOUND', 'Project not found', { headers }),
    ].map((envelope) => {
      expect(envelope.status).toBe(404);
      expect(envelope.headers).toMatchObject({
        'content-type': 'application/json',
        'x-request-id': 'declared',
      });
      return JSON.parse(envelope.body);
    });
    expect(bodies).toStrictEqual([
      {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
      },
      {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      },
      {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
      },
      {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      },
    ]);
  });

  test('a host header cannot drop nosniff', async () => {
    const response = publicApiRefusalResponse('FORBIDDEN', {
      headers: { 'x-content-type-options': 'none' },
    });
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await response.body?.cancel();
  });

  test('only busy and unavailable refusals carry retry guidance, defaulting to two seconds', async () => {
    const guidance = await Promise.all(
      (
        [
          'TOO_MANY_REQUESTS',
          'SERVICE_UNAVAILABLE',
          'INTERNAL_SERVER_ERROR',
          'GATEWAY_TIMEOUT',
          'NOT_FOUND',
        ] as const
      ).map(async (code) => {
        const response = publicApiRefusalResponse(code);
        await response.body?.cancel();
        return [code, response.headers.get('retry-after')];
      }),
    );
    expect(Object.fromEntries(guidance)).toEqual({
      TOO_MANY_REQUESTS: '2',
      SERVICE_UNAVAILABLE: '2',
      INTERNAL_SERVER_ERROR: null,
      GATEWAY_TIMEOUT: null,
      NOT_FOUND: null,
    });
    const hinted = publicApiRefusalResponse('SERVICE_UNAVAILABLE', {
      headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' },
    });
    await hinted.body?.cancel();
    expect(hinted.headers.get('retry-after')).toBe('Wed, 21 Oct 2026 07:28:00 GMT');
  });
});

describe('publicApiCodeForStatus', () => {
  test('answers each registered code for its own status', () => {
    for (const code of [...PUBLIC_API_ERROR_CODES, ...PUBLIC_API_TRANSPORT_ERROR_CODES]) {
      expect(publicApiCodeForStatus(PUBLIC_API_ERROR_STATUS_MAP[code]), code).toBe(code);
    }
  });
});

test('the failure codes are exactly the registered codes whose status the policy reports', () => {
  const registered = [...PUBLIC_API_ERROR_CODES, ...PUBLIC_API_TRANSPORT_ERROR_CODES];
  expect(
    registered.filter((code) => isPublicApiFailureStatus(PUBLIC_API_ERROR_STATUS_MAP[code])).sort(),
  ).toEqual([...PUBLIC_API_FAILURE_CODES].sort());
});

describe('isPublicApiPath', () => {
  test.each([
    { path: '/v1', expected: true },
    { path: '/v1/', expected: true },
    { path: '/v1/brains/local/search', expected: true },
    { path: '/v10', expected: false },
    { path: '/v1x/projects', expected: false },
    { path: '/api/v1/projects', expected: false },
    { path: '/', expected: false },
  ])('$path is a /v1 path: $expected', ({ path, expected }) => {
    expect(isPublicApiPath(path)).toBe(expected);
  });
});

describe('procedure deadlines', () => {
  test('default to 15 s for reads and 25 s for everything else', () => {
    const update = implement({ update: publicApiContract.brains.settings.update }).update.handler(
      () => {
        throw new Error('not called');
      },
    );
    expect({
      read: publicApiDefaultTimeoutMs(router.brains.documents.get),
      search: publicApiDefaultTimeoutMs(router.brains.search),
      update: publicApiDefaultTimeoutMs(update),
    }).toEqual({ read: 15_000, search: 15_000, update: 25_000 });
  });

  test('end every read before the first-party client gives up on it', () => {
    const reads = listPublicApiProcedures(publicApiContract)
      .filter(({ meta }) => meta.effect === 'read')
      .map(({ path, procedure }) => ({
        path: path.join('.'),
        budget: publicApiDefaultTimeoutMs(
          implement({ procedure }).procedure.handler(() => {
            throw new Error('not called');
          }),
        ),
      }));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter(({ budget }) => budget >= PUBLIC_API_CLIENT_TIMEOUT_MS)).toEqual([]);
  });

  const THEME_ETAG = '"alpha"';
  const deadlineContract = {
    brains: {
      documents: { content: { lookup: publicApiContract.brains.documents.content.lookup } },
    },
    me: { settings: { themes: { delete: publicApiContract.me.settings.themes.delete } } },
  };
  let gates = newGates();
  let abortedWhenReleased: boolean | undefined;
  const remaining: (number | undefined)[] = [];
  const warnings: { message: string; data: unknown }[] = [];

  function newGates() {
    return {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
      lateFailure: Promise.withResolvers<void>(),
    };
  }

  const deadlines = implement(deadlineContract).$context<{ requestId?: string }>();
  const deadlineAuthorization = deadlines.middleware(({ next }) => next());
  const authorizedDeadlines = deadlines.use(deadlineAuthorization);
  const ownedDeadlines = authorizedDeadlines.use(brainOwnership({ projectId: BRAIN }));
  const deadlineRouter = deadlines.router({
    brains: {
      documents: {
        content: {
          lookup: ownedDeadlines.brains.documents.content.lookup.handler(
            async ({ input, signal }) => {
              if (input.path === 'honors.md') return waitForAbort(signal);
              if (input.path === 'remaining.md') remaining.push(publicApiRemainingMs(signal));
              gates.entered.resolve();
              if (input.path === 'never.md') return new Promise<never>(() => {});
              await gates.release.promise;
              if (input.path === 'remaining.md') {
                remaining.push(publicApiRemainingMs(signal));
                return documentContent(input.path, '');
              }
              gates.lateFailure.resolve();
              throw Object.assign(new Error(`late failure: ${SECRET_DETAIL}`), { code: 'EIO' });
            },
          ),
        },
      },
    },
    me: {
      settings: {
        themes: {
          delete: authorizedDeadlines.me.settings.themes.delete.handler(
            async ({ input, signal }) => {
              if (input.params.themeId === 'saved-abort') return waitForAbort(signal);
              if (input.params.themeId === 'saved-remaining') {
                remaining.push(publicApiRemainingMs(signal));
                return DELETED_THEME;
              }
              gates.entered.resolve();
              await gates.release.promise;
              if (input.params.themeId === 'saved-fail')
                throw new Error(`write failed: ${SECRET_DETAIL}`);
              if (input.params.themeId === 'saved-enospc') {
                throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
              }
              abortedWhenReleased = signal?.aborted;
              return DELETED_THEME;
            },
          ),
        },
      },
    },
  });
  const deadlineFailures: PublicApiFailure<Context>[] = [];

  function deadlineHandler(timeoutMs?: () => number) {
    return createPublicApiPolicyHandler(deadlineRouter, {
      authorization: deadlineAuthorization,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      onFailure: (failure) => {
        deadlineFailures.push(failure);
      },
    });
  }

  function readRequest(name: string, signal?: AbortSignal): Request {
    return new Request(
      `http://127.0.0.1/v1/brains/${BRAIN}/documents/content?path=${name}.md`,
      signal === undefined ? {} : { signal },
    );
  }

  function writeRequest(themeId: string, signal?: AbortSignal): Request {
    return new Request(
      `http://127.0.0.1/v1/me/settings/themes/${themeId}?ifMatch=${encodeURIComponent(THEME_ETAG)}`,
      { method: 'DELETE', ...(signal === undefined ? {} : { signal }) },
    );
  }

  function track(response: Promise<Response | undefined>) {
    const state = { settled: false, response };
    response.then(
      () => {
        state.settled = true;
      },
      () => {
        state.settled = true;
      },
    );
    return state;
  }

  async function readEnvelope(response: Promise<Response | undefined>) {
    const settled = await response;
    return { status: settled?.status, body: await settled?.json() };
  }

  async function drainTurns(): Promise<void> {
    for (let turn = 0; turn < 3; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  const GATEWAY_TIMEOUT = {
    status: 504,
    body: {
      code: 'GATEWAY_TIMEOUT',
      message: 'Gateway Timeout',
      data: { type: 'urn:openknowledge:error:api-timeout' },
    },
  };
  const INTERNAL_SERVER_ERROR = {
    status: 500,
    body: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: { type: 'urn:openknowledge:error:internal' },
    },
  };
  const WRITE_OVERRUN = 'Public API write passed its budget';
  const ABANDONED_FAILURE = 'Public API read failed after it was abandoned';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    gates = newGates();
    waiting = newWaiting();
    abortedWhenReleased = undefined;
    remaining.length = 0;
    deadlineFailures.length = 0;
    warnings.length = 0;
    setRuntimeLoggerFactory((name) => {
      const ignore = () => {};
      return {
        error: ignore,
        warn: (data, message) => {
          if (name === 'public-api') warnings.push({ message, data });
        },
        info: ignore,
        debug: ignore,
      };
    });
  });

  afterEach(() => {
    gates.release.resolve();
    vi.useRealTimers();
  });

  test('a read whose work never settles answers 504 at the 15 s default, once', async () => {
    const pending = track(deadlineHandler().handle(readRequest('never'), {}));
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(pending.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEnvelope(pending.response)).toEqual(GATEWAY_TIMEOUT);
    expect(deadlineFailures).toMatchObject([
      { procedure: 'brains.documents.content.lookup', code: 'GATEWAY_TIMEOUT', status: 504 },
    ]);
    expect(deadlineFailures[0]?.cause).toMatchObject({ name: 'TimeoutError' });
  });

  test('a read that rejects after its 504 reports once and records the late fault at warn', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const response = deadlineHandler().handle(readRequest('late'), { requestId: 'late-read' });
      await gates.entered.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await readEnvelope(response)).toEqual(GATEWAY_TIMEOUT);
      expect(warnings).toEqual([]);
      gates.release.resolve();
      await gates.lateFailure.promise;
      await drainTurns();
      expect(unhandled).toEqual([]);
      expect(deadlineFailures).toMatchObject([
        { procedure: 'brains.documents.content.lookup', code: 'GATEWAY_TIMEOUT', status: 504 },
      ]);
      expect(warnings).toStrictEqual([
        {
          message: ABANDONED_FAILURE,
          data: {
            procedure: 'brains.documents.content.lookup',
            requestId: 'late-read',
            cause: { name: 'Error', code: 'EIO' },
          },
        },
      ]);
      expect(JSON.stringify(warnings)).not.toContain(SECRETS[0]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a read that stops at its deadline leaves no late record', async () => {
    const response = deadlineHandler().handle(readRequest('honors'), { requestId: 'honors' });
    await waiting.entered.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await readEnvelope(response)).toEqual(GATEWAY_TIMEOUT);
    expect(await waiting.observed.promise).toBe(true);
    await drainTurns();
    expect(deadlineFailures).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  test('a read answered at its deadline hands its own unsettled work to onAbandoned, and only that read does', async () => {
    const abandoned: { work: Promise<unknown>; context: unknown }[] = [];
    const handler = createPublicApiPolicyHandler(deadlineRouter, {
      authorization: deadlineAuthorization,
      onFailure: () => {},
      onAbandoned: (work, context) => {
        abandoned.push({ work, context });
      },
    });
    const context = { requestId: 'abandoned-read' };
    const response = handler.handle(readRequest('late'), context);
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await readEnvelope(response)).toEqual(GATEWAY_TIMEOUT);
    expect(abandoned.map((entry) => entry.context)).toEqual([
      { ...context, resHeaders: expect.any(Headers) },
    ]);
    const held = { settled: false };
    abandoned[0]?.work.then(
      () => {
        held.settled = true;
      },
      () => {
        held.settled = true;
      },
    );
    await drainTurns();
    expect(held.settled).toBe(false);
    gates.release.resolve();
    await gates.lateFailure.promise;
    await drainTurns();
    expect(held.settled).toBe(true);
    expect((await handler.handle(readRequest('remaining'), {}))?.status).toBe(200);
    expect((await handler.handle(writeRequest('saved-remaining'), {}))?.status).toBe(200);
    expect(abandoned).toHaveLength(1);
  });

  test('a read ended by server shutdown answers a retryable 503', async () => {
    const shutdown = new AbortController();
    const pending = deadlineHandler().handle(readRequest('never', shutdown.signal), {});
    await gates.entered.promise;
    shutdown.abort(new ServerShuttingDownError());
    const refused = await pending;
    expect({ status: refused?.status, body: await refused?.json() }).toEqual({
      status: 503,
      body: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'The server is shutting down.',
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      },
    });
    expect(refused?.headers.get('retry-after')).toBe('2');
    expect(deadlineFailures).toMatchObject([
      { procedure: 'brains.documents.content.lookup', code: 'SERVICE_UNAVAILABLE', status: 503 },
    ]);
  });

  test('publicApiRemainingMs reports the time left before a read deadline', async () => {
    const response = deadlineHandler(() => 1_000).handle(readRequest('remaining'), {});
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(400);
    gates.release.resolve();
    expect((await response)?.status).toBe(200);
    expect(remaining).toEqual([1_000, 600]);
  });

  test('publicApiRemainingMs reports zero once a read is past its deadline', async () => {
    const response = deadlineHandler(() => 1_000).handle(readRequest('remaining'), {});
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await readEnvelope(response)).toEqual(GATEWAY_TIMEOUT);
    gates.release.resolve();
    await drainTurns();
    expect(remaining).toEqual([1_000, 0]);
  });

  test('publicApiRemainingMs answers undefined for a write and for a signal no call owns', async () => {
    const response = await deadlineHandler().handle(writeRequest('saved-remaining'), {});
    expect(response?.status).toBe(200);
    expect(remaining).toEqual([undefined]);
    expect(publicApiRemainingMs(undefined)).toBeUndefined();
    expect(publicApiRemainingMs(new AbortController().signal)).toBeUndefined();
  });

  test('a write past the 25 s default is not cut off, returns its result and warns once', async () => {
    const pending = track(
      deadlineHandler().handle(writeRequest('saved-ignore'), { requestId: 'write-overrun' }),
    );
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(24_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(pending.settled).toBe(false);
    gates.release.resolve();
    expect(await readEnvelope(pending.response)).toEqual({ status: 200, body: DELETED_THEME });
    expect(abortedWhenReleased).toBe(false);
    expect(deadlineFailures).toEqual([]);
    expect(warnings).toStrictEqual([
      {
        message: WRITE_OVERRUN,
        data: {
          procedure: 'me.settings.themes.delete',
          requestId: 'write-overrun',
          budgetMs: 25_000,
        },
      },
    ]);
  });

  test('a write whose own error lands after 25 s answers 500, not 504', async () => {
    const pending = track(deadlineHandler().handle(writeRequest('saved-fail'), {}));
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pending.settled).toBe(false);
    gates.release.resolve();
    expect(await readEnvelope(pending.response)).toEqual(INTERNAL_SERVER_ERROR);
    expect(deadlineFailures).toMatchObject([
      { procedure: 'me.settings.themes.delete', code: 'INTERNAL_SERVER_ERROR', status: 500 },
    ]);
    expect(warnings.map(({ message }) => message)).toEqual([WRITE_OVERRUN]);
  });

  test('a client disconnect still aborts a write, which answers 499', async () => {
    const client = new AbortController();
    const pending = deadlineHandler().handle(writeRequest('saved-abort', client.signal), {});
    await waiting.entered.promise;
    client.abort();
    expect(await waiting.observed.promise).toBe(true);
    expect(await readEnvelope(pending)).toEqual({
      status: 499,
      body: {
        code: 'CLIENT_CLOSED_REQUEST',
        message: 'Client Closed Request',
        data: { type: 'urn:openknowledge:error:api-canceled' },
      },
    });
    expect(deadlineFailures).toMatchObject([
      { procedure: 'me.settings.themes.delete', code: 'CLIENT_CLOSED_REQUEST', status: 499 },
    ]);
    expect(warnings).toEqual([]);
  });

  test('a write that fails on its own after the client disconnects is recorded once at error', async () => {
    const records: { level: string; message: string; data: unknown }[] = [];
    setRuntimeLoggerFactory((name) => {
      const record = (level: string) => (data: unknown, message: string) => {
        if (name === 'public-api') records.push({ level, message, data });
      };
      return {
        error: record('error'),
        warn: record('warn'),
        info: record('info'),
        debug: record('debug'),
      };
    });
    const client = new AbortController();
    const pending = createPublicApiPolicyHandler(deadlineRouter, {
      authorization: deadlineAuthorization,
    }).handle(writeRequest('saved-enospc', client.signal), { requestId: 'write-after-close' });
    await gates.entered.promise;
    client.abort();
    gates.release.resolve();
    await pending;
    expect(records).toStrictEqual([
      {
        level: 'error',
        message: 'Public API request failed',
        data: {
          procedure: 'me.settings.themes.delete',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: 'write-after-close',
          cause: { name: 'Error', code: 'ENOSPC', stack: expect.any(String) },
        },
      },
    ]);
  });

  test('a write that finishes inside its budget leaves no overrun record', async () => {
    const response = await deadlineHandler().handle(writeRequest('saved-remaining'), {});
    expect(response?.status).toBe(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toEqual([]);
  });

  test.each([
    { budget: 2 ** 31 },
    { budget: Number.POSITIVE_INFINITY },
    { budget: Number.NaN },
    { budget: 0 },
  ])('a host budget of $budget ms falls back to the default', async ({ budget }) => {
    const pending = track(deadlineHandler(() => budget).handle(readRequest('never'), {}));
    await gates.entered.promise;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(pending.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEnvelope(pending.response)).toEqual(GATEWAY_TIMEOUT);
  });
});

describe('skill registry preview responses', () => {
  const contract = implement({ skillRegistry: { get: publicApiContract.skillRegistry.get } });
  const card = { title: 'Writer', description: null, image: null, listingUrl: null };
  const url = 'https://example.test/v1/skill-registry/skill?source=acme/tools/writer';

  test.for([
    { operationId: 'skillRegistry_preview', stream: true },
    { operationId: 'skillRegistry_preview', stream: false },
    { operationId: 'skillRegistry_get', stream: false },
  ])('$operationId with preview streaming set to $stream', async ({ operationId, stream }) => {
    const [routeMeta] = defineMeta('ok', (meta: PublicApiMeta) => meta);
    const read = getPublicApiMeta(publicApiContract.skillRegistry.discover);
    assert.isDefined(read);
    const listing = {
      ...card,
      files: Array.from({ length: 128 }, (_, i) => ({
        path: i === 0 ? 'SKILL.md' : `file-${i}.txt`,
        text: 'x'.repeat(1024),
      })),
    };
    const preview = bareOs
      .meta(
        openapi({ method: 'GET', path: '/v1/preview', operationId }),
        routeMeta(stream ? { ...read, streamPreviewJson: true } : read),
      )
      .output(RegistrySkillListingSchema)
      .handler(() => listing);
    const handler = createPublicApiPolicyHandler({ preview });
    const response = await handler.handle(new Request('https://example.test/v1/preview'), {});
    assert.isDefined(response);
    expect(response.status).toBe(200);
    assert.isNotNull(response.body);
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(Buffer.from(JSON.stringify(listing)))).toBe(true);
    const largest = Math.max(...chunks.map((chunk) => chunk.byteLength));
    if (stream) expect(largest).toBeLessThanOrEqual(65_536);
    else expect(largest).toBeGreaterThan(65_536);
  });

  test('streams the validated JSON in bounded UTF-8 chunks with the original response headers', async () => {
    const text = `${'a'.repeat(10_921)}📚漢字\n"\\\ud800${'\u0001'.repeat(70_000)}`;
    const listing = {
      ...card,
      description: '書'.repeat(70_000),
      files: [
        { path: 'SKILL.md', text, extra: 'not in the file schema' },
        { path: 'café.txt', text: `${'a'.repeat(65_535)}🌱` },
        { path: 'empty', text: '' },
        { path: 'binary', text: null },
      ],
      extra: { values: [true, 0, null, text] },
    };
    const handler = createPublicApiPolicyHandler({
      skillRegistry: { get: contract.skillRegistry.get.handler(() => listing) },
    });
    const response = await handler.handle(
      new Request(`${url}&includeContent=true`, { headers: { 'if-match': '*' } }),
      {},
      { headers: { 'x-request-id': 'preview' } },
    );
    expect(response?.status).toBe(200);
    if (!response?.body) throw new Error('Missing preview body');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toBe('preview');
    expect(response.headers.has('standard-server')).toBe(false);
    expect(response.headers.has('etag')).toBe(false);
    const chunks: Uint8Array[] = [];
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for await (const chunk of response.body) {
      decoder.decode(chunk);
      chunks.push(chunk);
    }
    expect(Math.max(...chunks.map((chunk) => chunk.byteLength))).toBeLessThanOrEqual(65_536);
    const expected = JSON.stringify(RegistrySkillListingSchema.parse(listing));
    expect(Buffer.concat(chunks).equals(Buffer.from(expected))).toBe(true);
  });

  test('cancelling a preview stops serialization before the last file', async ({
    onTestFinished,
  }) => {
    const tail = 'last file of a cancelled preview';
    const listing = {
      ...card,
      files: [
        { path: 'SKILL.md', text: 'x'.repeat(200_000) },
        { path: 'last.md', text: tail },
      ],
    };
    const handler = createPublicApiPolicyHandler({
      skillRegistry: { get: contract.skillRegistry.get.handler(() => listing) },
    });
    const encoded = vi.spyOn(JSON, 'stringify');
    onTestFinished(() => encoded.mockRestore());
    const request = () => handler.handle(new Request(`${url}&includeContent=true`), {});
    const reader = (await request())?.body?.getReader();
    if (!reader) throw new Error('Missing preview body');
    expect((await reader.read()).value?.byteLength).toBeGreaterThan(0);
    await reader.cancel();
    expect((await reader.read()).done).toBe(true);
    expect(encoded.mock.calls.some(([value]) => value === tail)).toBe(false);
    expect(await (await request())?.json()).toEqual(listing);
    expect(encoded.mock.calls.some(([value]) => value === tail)).toBe(true);
  });

  test('aborting the request after the first chunk ends the preview stream', async () => {
    const listing = {
      ...card,
      files: [
        { path: 'SKILL.md', text: 'x'.repeat(200_000) },
        { path: 'last.md', text: 'tail' },
      ],
    };
    const handler = createPublicApiPolicyHandler({
      skillRegistry: { get: contract.skillRegistry.get.handler(() => listing) },
    });
    const client = new AbortController();
    const response = await handler.handle(
      new Request(`${url}&includeContent=true`, { signal: client.signal }),
      {},
    );
    const reader = response?.body?.getReader();
    if (!reader) throw new Error('Missing preview body');
    expect((await reader.read()).value?.byteLength).toBeGreaterThan(0);
    client.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('answers complete card-only reads and refuses a specific If-Match on untagged previews', async () => {
    const largeCard = { ...card, title: 'a'.repeat(100_000) };
    const handler = createPublicApiPolicyHandler({
      skillRegistry: {
        get: contract.skillRegistry.get.handler(({ input }) =>
          input.includeContent
            ? { ...largeCard, files: [{ path: 'SKILL.md', text: 'x' }] }
            : largeCard,
        ),
      },
    });
    const listed = await handler.handle(new Request(url), {});
    expect(listed?.status).toBe(200);
    expect(await listed?.json()).toEqual(largeCard);
    const mismatch = await handler.handle(
      new Request(`${url}&includeContent=true`, { headers: { 'if-match': '"old"' } }),
      {},
    );
    expect(mismatch?.status).toBe(412);
    expect(await mismatch?.json()).toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
});

describe('handler options', () => {
  test.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])(
    'refuses a maxBodyBytes of %s at construction',
    (maxBodyBytes) => {
      expect(() => createPublicApiPolicyHandler(router, { authorization, maxBodyBytes })).toThrow(
        RangeError,
      );
    },
  );
});

describe('conformance registration', () => {
  const declared = {
    label: 'registration probe',
    fetch: send,
    jsonRoute: { method: 'QUERY', path: `/v1/brains/${BRAIN}/search` },
    getRoute: { path: `/v1/brains/${BRAIN}/documents/lookup?path=alpha.md` },
    unknownPath: `/v1/brains/${BRAIN}/unknown`,
    maxBodyBytes: MAX_BODY_BYTES,
    requestIdHeader: { echoesValidInbound: true },
    unauthenticated: {
      path: `/v1/brains/${BRAIN}/search`,
      method: 'QUERY',
      expectChallenge: true,
    },
    fault: { trigger: () => send('/'), secrets: SECRETS },
    opaqueOriginPost: { path: `/v1/brains/${BRAIN}/documents/${DOCUMENT_ID}` },
    foreignProject: { served: {}, projectId: 'another-project' },
  };

  test.each([
    { vector: 'request-id', capability: 'requestIdHeader' },
    { vector: 'unauthenticated', capability: 'unauthenticated' },
    { vector: 'fault-masking', capability: 'fault' },
    { vector: 'opaque-origin-bodyless-post', capability: 'opaqueOriginPost' },
    { vector: 'foreign-project', capability: 'foreignProject' },
  ] as const)(
    'refuses a target that neither declares $capability nor skips $vector',
    ({ vector, capability }) => {
      const target = { ...declared, [capability]: undefined };
      expect(() => registerPublicApiConformance(target)).toThrow(
        `declares neither ${capability} nor a reason to skip "${vector}"`,
      );
      expect(() => registerPublicApiConformance({ ...target, skip: { [vector]: '  ' } })).toThrow(
        `skips "${vector}" without a reason`,
      );
    },
  );

  test('refuses a skip that names an unknown vector', () => {
    expect(() =>
      registerPublicApiConformance({
        ...declared,
        skip: { 'no-such-vector': 'a reason' } as never,
      }),
    ).toThrow('skips unknown vector "no-such-vector"');
  });
});

describe('conformance vectors against faulty hosts', () => {
  type HeaderEdit = (headers: Headers, status: number, sent: Headers) => void;

  async function rewritten(pending: Promise<Response>, sent: Headers, edit: HeaderEdit) {
    const response = await pending;
    const headers = new Headers(response.headers);
    edit(headers, response.status, sent);
    return new Response(response.body, { status: response.status, headers });
  }

  function hostThat(edit: HeaderEdit): PublicApiConformanceTarget {
    const fault = nodeTarget.fault;
    if (fault === undefined) throw new Error('the node target declares a fault trigger');
    return {
      ...nodeTarget,
      fetch: (path, init) =>
        rewritten(nodeTarget.fetch(path, init), new Headers(init?.headers), edit),
      fault: {
        ...fault,
        trigger: (headers) => rewritten(fault.trigger(headers), new Headers(headers), edit),
      },
    };
  }

  test('passes for a host that echoes valid ids and replaces invalid ones everywhere', async () => {
    await expect(runPublicApiConformanceVector('request-id', nodeTarget)).resolves.toBeUndefined();
  });

  test.each([
    {
      host: 'drops the id on a masked 5xx',
      edit: ((headers, status) => {
        if (status >= 500) headers.delete('x-request-id');
      }) satisfies HeaderEdit,
    },
    ...[404, 415, 401].map((refused) => ({
      host: `drops the id on a ${refused} refusal`,
      edit: ((headers, status) => {
        if (status === refused) headers.delete('x-request-id');
      }) satisfies HeaderEdit,
    })),
    {
      host: 'reflects an invalid inbound id',
      edit: ((headers, _status, sent) => {
        const inbound = sent.get('x-request-id');
        if (inbound !== null) headers.set('x-request-id', inbound);
      }) satisfies HeaderEdit,
    },
    {
      host: 'mints a fresh id on a masked 5xx instead of echoing',
      edit: ((headers, status) => {
        if (status >= 500) headers.set('x-request-id', crypto.randomUUID());
      }) satisfies HeaderEdit,
    },
  ])('request-id fails for a host that $host', async ({ edit }) => {
    await expect(runPublicApiConformanceVector('request-id', hostThat(edit))).rejects.toThrow();
  });

  test('fault-masking fails for a host whose masked fault carries an unregistered code', async () => {
    const fault = nodeTarget.fault;
    if (fault === undefined) throw new Error('the node target declares a fault trigger');
    const unregistered: PublicApiConformanceTarget = {
      ...nodeTarget,
      fault: {
        ...fault,
        trigger: async (headers) => {
          const response = await fault.trigger(headers);
          const body = (await response.json()) as Record<string, unknown>;
          return Response.json(
            { ...body, code: 'BAD_GATEWAY' },
            { status: response.status, headers: response.headers },
          );
        },
      },
    };
    await expect(
      runPublicApiConformanceVector('fault-masking', nodeTarget),
    ).resolves.toBeUndefined();
    await expect(runPublicApiConformanceVector('fault-masking', unregistered)).rejects.toThrow();
  });

  test('fails a host that lets a bodyless opaque-origin POST reach the procedure', async () => {
    const unguarded: PublicApiConformanceTarget = {
      ...nodeTarget,
      opaqueOriginPost: {
        path: `/v1/brains/${BRAIN}/documents/${DOCUMENT_ID}`,
        headers: AUTHORIZED,
      },
    };
    await expect(
      runPublicApiConformanceVector('opaque-origin-bodyless-post', unguarded),
    ).rejects.toThrow();
  });

  test('the foreign-brain vector fails a host that leaves a brain route unmounted, though it answers 404 NOT_FOUND', async () => {
    const unmounted: PublicApiConformanceTarget = {
      ...nodeTarget,
      fetch: (path, init) =>
        path.startsWith('/v1/brains/project-2/search')
          ? Promise.resolve(publicApiRouteNotFound())
          : send(path, init),
    };
    await expect(
      runPublicApiConformanceVector('foreign-project', nodeTarget),
    ).resolves.toBeUndefined();
    await expect(runPublicApiConformanceVector('foreign-project', unmounted)).rejects.toThrow();
  });
});

describe('middleware duplication', () => {
  const documentsContract = { brains: { documents: publicApiContract.brains.documents } };

  function documentsRouters() {
    let runs = 0;
    const implementer = implement(documentsContract).$context<{ request: Request }>();
    const guarded = implementer.use(async ({ next }) => {
      runs += 1;
      return next();
    });
    const procedures = {
      brains: {
        documents: {
          get: guarded.brains.documents.get.handler(({ input }) =>
            documentMetadata(`${input.documentId}.md`),
          ),
          lookup: guarded.brains.documents.lookup.handler(({ input }) =>
            documentMetadata(input.path),
          ),
        },
      },
    };
    return {
      duplicated: guarded.router(procedures),
      single: implementer.router(procedures),
      runs: () => runs,
    };
  }

  const lookupInput = { brainId: BRAIN, path: 'alpha.md' };
  const callContext = () => ({ context: { request: new Request('http://127.0.0.1/') } });

  async function runsPerCall(invoke: () => Promise<unknown>, runs: () => number): Promise<number> {
    const before = runs();
    await invoke();
    return runs() - before;
  }

  test('the documents.ts construction runs the router middleware twice and the guard names it', async () => {
    const { duplicated, runs } = documentsRouters();
    const lookup = duplicated.brains.documents.lookup;
    expect(await runsPerCall(() => call(lookup, lookupInput, callContext()), runs)).toBe(2);
    expect(() => assertNoDuplicateMiddleware(duplicated)).toThrow(/"brains\.documents\.get"/);
    expect(() => createPublicApiPolicyHandler(duplicated)).toThrow(/runs the same middleware/);
  });

  test('building the router from the bare implementer runs the middleware once', async () => {
    const { single, runs } = documentsRouters();
    const lookup = single.brains.documents.lookup;
    expect(await runsPerCall(() => call(lookup, lookupInput, callContext()), runs)).toBe(1);
    expect(() => assertNoDuplicateMiddleware(single)).not.toThrow();
  });

  test('a lazy router entry is refused rather than skipped', () => {
    const implementer = implement(documentsContract).$context<{ request: Request }>();
    expect(() =>
      assertNoDuplicateMiddleware({
        brains: implementer.lazy(async () => ({ default: documentsRouters().single })),
      }),
    ).toThrow(TypeError);
  });
});

describe('fetchRequestWithId', () => {
  test('stamps the id a host assigns over the one the request carries and keeps the body', async () => {
    const inbound = new Request(`http://127.0.0.1/v1/brains/${BRAIN}/search`, {
      method: 'QUERY',
      headers: { 'x-request-id': 'client-1', 'content-type': 'application/json' },
      body: QUERY_JSON,
    });
    const stamped = fetchRequestWithId(inbound, 'host-assigned.1');
    expect({
      requestId: stamped.headers.get('x-request-id'),
      method: stamped.method,
      contentType: stamped.headers.get('content-type'),
      body: await stamped.text(),
    }).toEqual({
      requestId: 'host-assigned.1',
      method: 'QUERY',
      contentType: 'application/json',
      body: QUERY_JSON,
    });
    const already = new Request(`http://127.0.0.1/v1/brains/${BRAIN}/search`, {
      headers: { 'x-request-id': 'host-assigned.1' },
    });
    expect(fetchRequestWithId(already, 'host-assigned.1')).toBe(already);
  });

  test('keeps the inbound signal, so a client disconnect still aborts the stamped request', () => {
    const client = new AbortController();
    const inbound = new Request(`http://127.0.0.1/v1/brains/${BRAIN}/documents`, {
      signal: client.signal,
    });
    const stamped = fetchRequestWithId(inbound, 'host-assigned.1');
    expect(stamped).not.toBe(inbound);
    expect(stamped.signal.aborted).toBe(false);
    const reason = new Error('client went away');
    client.abort(reason);
    expect({ aborted: stamped.signal.aborted, reason: stamped.signal.reason }).toEqual({
      aborted: true,
      reason,
    });
  });
});

describe('string format input validation', () => {
  test('returns 400 with a readable hostname issue that carries only its message and path', async () => {
    const os = implement(publicApiContract.workspaces.companyDomains.approve).$context<{
      request: Request;
    }>();
    const auth = bareOs.$context<{ request: Request }>().middleware(async ({ next }) => next());
    const handler = createPublicApiPolicyHandler(
      {
        approve: os.use(auth).handler(
          answeringCreatedOrExisting(async (): Promise<never> => {
            throw new Error('should not run');
          }),
        ),
      },
      { authorization: auth },
    );
    for (const invalid of ['NOT_A_DOMAIN', 'localhost', `${'a'.repeat(64)}.com`]) {
      const request = new Request(
        `http://127.0.0.1/v1/workspaces/acme/company-domains/${encodeURIComponent(invalid)}`,
        { method: 'PUT' },
      );
      const response = await handler.handle(request, { request });
      expect(response?.status, invalid).toBe(400);
      const body = (await response?.json()) as {
        code: string;
        message: string;
        data: { issues: Record<string, unknown>[]; type: string };
      };
      expect(body, invalid).toEqual({
        code: 'BAD_REQUEST',
        message: 'Input validation failed',
        data: {
          issues: [
            {
              path: ['domain'],
              message: 'Invalid domain name: expected a lowercase email domain such as acme.com',
            },
          ],
          type: 'urn:openknowledge:error:invalid-request',
        },
      });
    }
  });

  test('keeps message-only and structured non-issue BAD_REQUEST refusals defined', async () => {
    const os = implement(publicApiContract.workspaces.companyDomains.approve);
    const auth = bareOs.$context<{ request: Request }>().middleware(async ({ next }) => next());
    const handler = createPublicApiPolicyHandler(
      {
        approve: os.use(auth).handler(
          answeringCreatedOrExisting(async ({ input, errors }): Promise<never> => {
            if (input.domain === 'header.acme.com') {
              throw errors.BAD_REQUEST({
                message: 'Invalid agent name header',
                data: {
                  reason: 'invalid_request',
                  field: 'openknowledge-session-name',
                  detail: 'Use a non-empty agent name.',
                },
              });
            }
            throw errors.BAD_REQUEST({ message: 'Invalid cursor' });
          }),
        ),
      },
      { authorization: auth },
    );

    const headerReq = new Request(
      'http://127.0.0.1/v1/workspaces/acme/company-domains/header.acme.com',
      {
        method: 'PUT',
      },
    );
    const headerRes = await handler.handle(headerReq, { request: headerReq });
    expect(headerRes?.status).toBe(400);
    expect(await headerRes?.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'Invalid agent name header',
      data: {
        reason: 'invalid_request',
        field: 'openknowledge-session-name',
        detail: 'Use a non-empty agent name.',
        type: 'urn:openknowledge:error:invalid-request',
      },
    });

    const plainReq = new Request(
      'http://127.0.0.1/v1/workspaces/acme/company-domains/plain.acme.com',
      {
        method: 'PUT',
      },
    );
    const plainRes = await handler.handle(plainReq, { request: plainReq });
    expect(plainRes?.status).toBe(400);
    expect(await plainRes?.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'Invalid cursor',
      data: {
        type: 'urn:openknowledge:error:invalid-request',
      },
    });
  });

  test('keeps a listed specific data.type on an HTTP-kind fallback and sanitizes an unlisted one', async () => {
    const os = implement(publicApiContract.workspaces.companyDomains.approve);
    const auth = bareOs.$context<{ request: Request }>().middleware(async ({ next }) => next());
    const handler = createPublicApiPolicyHandler(
      {
        approve: os.use(auth).handler(
          answeringCreatedOrExisting(async ({ input, errors }): Promise<never> => {
            if (input.domain === 'specific.acme.com') {
              throw errors.BAD_REQUEST({
                message: 'Invalid frontmatter patch',
                data: { type: 'urn:openknowledge:error:invalid-frontmatter-patch' },
              });
            }
            throw errors.BAD_REQUEST({
              message: 'Unknown failure',
              data: { type: 'urn:openknowledge:error:not-on-the-error-list' },
            });
          }),
        ),
      },
      { authorization: auth },
    );

    const specificReq = new Request(
      'http://127.0.0.1/v1/workspaces/acme/company-domains/specific.acme.com',
      { method: 'PUT' },
    );
    const specificRes = await handler.handle(specificReq, { request: specificReq });
    expect(specificRes?.status).toBe(400);
    expect(await specificRes?.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'Invalid frontmatter patch',
      data: { type: 'urn:openknowledge:error:invalid-frontmatter-patch' },
    });

    const unlistedReq = new Request(
      'http://127.0.0.1/v1/workspaces/acme/company-domains/unlisted.acme.com',
      { method: 'PUT' },
    );
    const unlistedRes = await handler.handle(unlistedReq, { request: unlistedReq });
    expect(unlistedRes?.status).toBe(400);
    expect(await unlistedRes?.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'Unknown failure',
      data: { type: 'urn:openknowledge:error:invalid-request' },
    });
  });
});

describe('an answer a brain operation lists', () => {
  const listedContract = {
    brains: {
      folderSync: {
        capabilities: { get: publicApiContract.brains.folderSync.capabilities.get },
        batches: { stage: publicApiContract.brains.folderSync.batches.stage },
      },
      settings: {
        get: publicApiContract.brains.settings.get,
        update: publicApiContract.brains.settings.update,
      },
    },
  };
  const listed = implement(listedContract).$context<{ request: Request }>();
  const listedAuthorization = listed.middleware(({ next }) => next());
  const owned = listed.use(listedAuthorization).use(brainOwnership({ projectId: BRAIN }));
  const refusingAgentHeader = owned.use(
    brainAuthorization({ authorize: localBrainAuthorizer(BRAIN) }),
  );
  const listedHandler = createPublicApiPolicyHandler(
    listed.router({
      brains: {
        folderSync: {
          capabilities: {
            get: owned.brains.folderSync.capabilities.get.handler(() => {
              throw new Error(`capabilities failed: ${SECRET_DETAIL}`);
            }),
          },
          batches: {
            stage: refusingAgentHeader.brains.folderSync.batches.stage.handler(() => {
              throw new Error('not reached');
            }),
          },
        },
        settings: {
          get: owned.brains.settings.get.handler(() => {
            throw new Error(`settings failed: ${SECRET_DETAIL}`);
          }),
          update: owned.brains.settings.update.handler(() => {
            throw new Error('not reached');
          }),
        },
      },
    }),
    { authorization: listedAuthorization, onFailure: () => undefined },
  );
  const stagePath = `/v1/brains/${BRAIN}/folder-sync/bindings/binding-1/batches/stage`;
  const settingsPath = `/v1/brains/${BRAIN}/settings`;

  async function answered(path: string, init: RequestInit = {}) {
    const request = new Request(`http://127.0.0.1${path}`, init);
    const response = await listedHandler.handle(request, { request });
    if (response === undefined) throw new Error(`${path} matched no procedure`);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const textBody = { headers: { 'content-type': 'text/plain' }, body: 'not json' };

  test.each([
    {
      name: 'an unexpected failure of a folder-sync read',
      path: `/v1/brains/${BRAIN}/folder-sync/capabilities`,
      init: {},
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
    },
    {
      name: 'a folder-sync change whose body is not JSON',
      path: stagePath,
      init: { method: 'POST', ...textBody },
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
    },
    {
      name: 'a folder-sync change whose agent header is not valid',
      path: stagePath,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'openknowledge-session-id': 'bad connection',
        },
        body: '{}',
      },
      status: 400,
      code: 'AGENT_HEADER_INVALID',
    },
    {
      name: 'an unexpected failure of a settings read',
      path: settingsPath,
      init: {},
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
    },
    {
      name: 'a settings change whose body is not JSON',
      path: settingsPath,
      init: { method: 'PATCH', ...textBody },
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
    },
    {
      name: 'a settings change whose body is over the ceiling',
      path: settingsPath,
      init: {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024) }),
      },
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
    },
  ])('$name answers $status with its code and no secret', async ({ path, init, status, code }) => {
    const { status: answeredStatus, body } = await answered(path, init);
    expect(answeredStatus).toBe(status);
    expect(body).toMatchObject({ code });
    expect(JSON.stringify(body)).not.toContain(SECRETS[0]);
  });

  test('the masked failure keeps no detail of the fault', async () => {
    const { body } = await answered(`/v1/brains/${BRAIN}/folder-sync/capabilities`);
    expect(body).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: { type: 'urn:openknowledge:error:internal' },
    });
  });
});

describe('the success status a write chooses', () => {
  test('a write that declares 200 and 201 but whose handler cannot choose is refused when the handler is built', () => {
    const skills = implement({
      brains: { skills: { replace: publicApiContract.brains.skills.replace } },
    }).$context<TestContext>();
    const admitted = skills.middleware(({ next }) => next());
    const router = skills.router({
      brains: {
        skills: {
          replace: skills
            .use(admitted)
            .use(brainOwnership({ projectId: BRAIN }, { resource: 'brain' }))
            .brains.skills.replace.handler(() => {
              throw new Error('A handler refused at construction never runs');
            }),
        },
      },
    });
    expect(() => createPublicApiPolicyHandler(router, { authorization: admitted })).toThrow(
      /brains\.skills\.replace.*200 and 201/,
    );
  });

  test('a write that declares one status but whose handler chooses is refused when the handler is built', () => {
    const creates = implement({
      brains: { documents: { create: publicApiContract.brains.documents.create } },
    }).$context<TestContext>();
    const admits = creates.middleware(({ next }) => next());
    const router = creates.router({
      brains: {
        documents: {
          create: creates
            .use(admits)
            .use(brainOwnership({ projectId: BRAIN }, { resource: 'brain' }))
            .brains.documents.create.handler(
              answeringCreatedOrExisting(async ({ input }) => ({
                created: false,
                answer: {
                  document: documentMetadata(input.path),
                  etag: '"r1"',
                  summary: null,
                  warnings: [],
                  brokenLinks: [],
                  brokenLinkSuppression: null,
                  hints: [],
                },
              })),
            ),
        },
      },
    });
    expect(() => createPublicApiPolicyHandler(router, { authorization: admits })).toThrow(
      /brains\.documents\.create.*declares only 201/,
    );
  });
});
