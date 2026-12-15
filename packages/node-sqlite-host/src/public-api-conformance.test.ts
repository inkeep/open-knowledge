import { Agent, request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { MAX_BODY_BYTES } from '../../server/src/http/request-body-policy.ts';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  PAGE_NOT_ADMITTED_REMEDIATION,
} from '../../server/src/ingress-policy.ts';
import { registerPublicApiConformance } from '../../server/src/public-api/conformance.test-helper.ts';
import { localV1ServedContract } from '../../server/src/public-api/local-v1-routes.ts';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const commentFault = vi.hoisted(() => ({ secrets: [] as readonly string[] }));

vi.mock('@inkeep/openknowledge-sqlite-storage/node-storage', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@inkeep/openknowledge-sqlite-storage/node-storage')>();
  return {
    ...actual,
    createCommentsService(...args: Parameters<typeof actual.createCommentsService>) {
      const service = actual.createCommentsService(...args);
      return {
        ...service,
        async list(...listArgs: Parameters<typeof service.list>) {
          if (commentFault.secrets.length > 0) {
            throw new Error(`comment store failed: ${commentFault.secrets.join(' | ')}`);
          }
          return service.list(...listArgs);
        },
      };
    },
  };
});

const SECRETS = [
  'SENTINEL-FOLDER-6f1c',
  'SELECT * FROM comment_threads',
  '/Users/secret/path',
  'Bearer tok_secret',
];
const SEEDED_DOC = 'alpha';
const SEEDED_BODY = 'Alpha conformance body sentence.';
const CONTENT_PATH = `/v1/brains/local/documents/content?path=${SEEDED_DOC}.md`;
const METADATA_PATH = `/v1/brains/local/documents/lookup?path=${SEEDED_DOC}.md`;
const SEARCH_PATH = '/v1/brains/local/search';
const SEARCH_BODY = { query: 'alpha' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCAL_TRUST_MODEL =
  'the local server takes no credential; its trust model is transport-level (loopback bind plus the Host, Origin and peer boundary), so no request can be unauthenticated';

interface AgentResponse {
  readonly status: number;
  readonly body: string;
}

const PAD_CHUNK = Buffer.alloc(64 * 1024, 'x');
const FOLLOW_UP_TIMEOUT_MS = 3_000;

function* oversizeJsonChunks(): Generator<Buffer> {
  yield Buffer.from('{"pad":"');
  for (let sent = 0; sent <= MAX_BODY_BYTES + PAD_CHUNK.byteLength; sent += PAD_CHUNK.byteLength) {
    yield PAD_CHUNK;
  }
  yield Buffer.from('"}');
}

function requestOnAgent(
  agent: Agent,
  port: number,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly chunks?: Iterable<Buffer>;
  } = {},
): Promise<AgentResponse> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
        agent,
      },
      (res) => {
        const received: Buffer[] = [];
        res.on('data', (chunk: Buffer) => received.push(chunk));
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            body: Buffer.concat(received).toString('utf-8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.setTimeout(FOLLOW_UP_TIMEOUT_MS, () => req.destroy(new Error(`timed out: ${path}`)));
    const chunks = options.chunks?.[Symbol.iterator]();
    const pump = (): void => {
      for (let next = chunks?.next(); next !== undefined && !next.done; next = chunks?.next()) {
        if (!req.write(next.value)) {
          req.once('drain', pump);
          return;
        }
      }
      req.end();
    };
    pump();
  });
}

function localServer(secrets: readonly string[] = []) {
  let rig: FolderHostRig | undefined;

  beforeAll(async () => {
    commentFault.secrets = secrets;
    rig = await bootFolderHostRig({ [`${SEEDED_DOC}.md`]: `# Alpha\n\n${SEEDED_BODY}\n` });
  }, 60_000);

  afterAll(async () => {
    commentFault.secrets = [];
    await rig?.close();
  });

  function port(): number {
    if (rig === undefined) throw new Error('server did not boot');
    return rig.port;
  }

  return {
    port,
    fetch: (path: string, init?: RequestInit) =>
      fetch(new URL(path, `http://127.0.0.1:${port()}`), asCli(init)),
  };
}

describe('the folder host /v1 brain data on its real listener', () => {
  const server = localServer(SECRETS);

  registerPublicApiConformance({
    label: 'local project data',
    fetch: server.fetch,
    jsonRoute: { method: 'QUERY', path: SEARCH_PATH, validBody: SEARCH_BODY },
    getRoute: { path: METADATA_PATH },
    unknownPath: '/v1/brains/local/no-such-route',
    maxBodyBytes: MAX_BODY_BYTES,
    requestIdHeader: { echoesValidInbound: true },
    fault: {
      trigger: (headers) => server.fetch('/v1/brains/local/comments', { headers }),
      secrets: SECRETS,
    },
    opaqueOriginPost: { path: '/v1/brains/local/comments', listed: true, code: 'INVALID_ORIGIN' },
    foreignProject: {
      served: localV1ServedContract(
        new Set([
          'standard-profile',
          'comments-repository',
          'namespace-repository',
          'asset-uploads',
        ]),
      ),
      projectId: 'another-project',
    },
    skip: { unauthenticated: LOCAL_TRUST_MODEL },
  });

  test('the conformance routes answer a valid request', async () => {
    const searched = await vi.waitFor(
      async () => {
        const answered = await server.fetch(SEARCH_PATH, {
          method: 'QUERY',
          headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
          body: JSON.stringify(SEARCH_BODY),
        });
        expect(answered.status).not.toBe(503);
        return answered;
      },
      { timeout: 15_000, interval: 100 },
    );
    const results = (await searched.json()) as { items: { path: string }[] };
    expect({
      status: searched.status,
      cacheControl: searched.headers.get('cache-control'),
      requestId: searched.headers.get('x-request-id'),
    }).toEqual({ status: 200, cacheControl: 'no-store', requestId: expect.stringMatching(UUID) });
    expect(results.items.some((result) => result.path.includes(SEEDED_DOC))).toBe(true);

    const metadata = await server.fetch(METADATA_PATH);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      kind: 'document',
      path: `${SEEDED_DOC}.md`,
      documentType: 'markdown',
    });
  });

  test('a comment store fault answers the fixed 500 envelope with the echoed request id', async () => {
    const faulted = await server.fetch('/v1/brains/local/comments', {
      headers: { 'x-request-id': 'conformance-fault-1' },
    });
    expect({
      status: faulted.status,
      requestId: faulted.headers.get('x-request-id'),
      body: await faulted.json(),
    }).toEqual({
      status: 500,
      requestId: 'conformance-fault-1',
      body: {
        defined: true,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        data: {
          instance: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
          type: 'urn:openknowledge:error:internal',
        },
      },
    });
  });

  test('the pollution vectors left the server process prototype clean', () => {
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('a rebound Host header is refused before the document is read', async () => {
    const refused = await rawRequest(server.port(), CONTENT_PATH, {
      headers: { host: 'attacker.example' },
    });
    expect({
      status: refused.status,
      contentType: refused.headers['content-type'],
      cacheControl: refused.headers['cache-control'],
      requestId: refused.headers['x-request-id'],
      body: JSON.parse(refused.body),
    }).toEqual({
      status: 403,
      contentType: 'application/json',
      cacheControl: 'no-store',
      requestId: expect.stringMatching(UUID),
      body: {
        defined: true,
        code: 'HOST_NOT_ALLOWED',
        message: `Host header not allowed. ${HOST_NOT_ADMITTED_REMEDIATION}`,
      },
    });
    expect(refused.body).not.toContain(SEEDED_BODY);

    const admitted = await rawRequest(server.port(), CONTENT_PATH);
    expect(admitted.status).toBe(200);
    expect(admitted.body).toContain(SEEDED_BODY);
  });

  test('a cross-site Origin cannot search', async () => {
    const refused = await rawRequest(server.port(), SEARCH_PATH, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify(SEARCH_BODY),
    });
    expect({
      status: refused.status,
      contentType: refused.headers['content-type'],
      cacheControl: refused.headers['cache-control'],
      requestId: refused.headers['x-request-id'],
      body: JSON.parse(refused.body),
    }).toEqual({
      status: 403,
      contentType: 'application/json',
      cacheControl: 'no-store',
      requestId: expect.stringMatching(UUID),
      body: {
        defined: true,
        code: 'INVALID_ORIGIN',
        message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
      },
    });
    expect(refused.body).not.toContain('results');
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('a keep-alive connection serves the next request after an oversize streamed body is refused', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const refused = await requestOnAgent(agent, server.port(), SEARCH_PATH, {
        method: 'QUERY',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        chunks: oversizeJsonChunks(),
      });
      expect(refused.status).toBe(413);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });

      const next = await requestOnAgent(agent, server.port(), '/v1/brains/local/no-such-route');
      expect(next.status).toBe(404);
      expect(JSON.parse(next.body)).toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      agent.destroy();
    }
  });
});
