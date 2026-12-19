import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { localServerContract } from '@inkeep/openknowledge-core/local-api';
import {
  createPublicApiClient,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { AcpRegistry } from '../../server/src/acp/registry.ts';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  OPAQUE_ORIGIN_REFUSAL_DETAIL,
  PAGE_NOT_ADMITTED_REMEDIATION,
} from '../../server/src/ingress-policy.ts';
import { getLogger, PinoLogger } from '../../server/src/logger.ts';
import { concretePath } from '../../server/src/public-api/concrete-path.test-helper.ts';
import {
  LOCAL_V1_NOT_SERVED,
  localV1ServedContract,
  localV1Service,
  type PublicApiProcedurePath,
} from '../../server/src/public-api/local-v1-routes.ts';
import {
  parseProblem,
  type RawResponse,
  rawRequest,
} from '../../server/src/synthetic-http.test-helper.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const registryFixture = vi.hoisted(() => {
  const calls: { url: string; rsc: string | undefined; redirect: RequestRedirect | undefined }[] =
    [];
  const fetchRegistry = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({
      url,
      rsc: (init?.headers as Record<string, string> | undefined)?.RSC,
      redirect: init?.redirect,
    });
    if (url !== 'https://www.skills.sh/') throw new Error('Unexpected skill registry request');
    return new Response('<html>no cards here</html>', { status: 200 });
  };
  return { calls, fetchRegistry };
});

vi.mock('../../server/src/skill-registry-api.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../server/src/skill-registry-api.ts')>();
  return {
    ...original,
    createSkillRegistryApi: (options: Parameters<typeof original.createSkillRegistryApi>[0]) =>
      original.createSkillRegistryApi({
        ...options,
        fetch: options.fetch ?? (registryFixture.fetchRegistry as typeof fetch),
      }),
  };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEEDED_BODY = 'Seeded boundary body sentence.';
const CONTENT_PATH = '/v1/brains/local/documents/content?path=alpha.md';
const SEARCH_PATH = '/v1/brains/local/search';
const CROSS_SITE_ORIGIN = 'http://evil.example';
const ORIGIN_REFUSAL = `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`;
const OPAQUE_ORIGIN_REFUSAL = `Origin not allowed. ${OPAQUE_ORIGIN_REFUSAL_DETAIL}`;
const FORWARDED_FOR = '203.0.113.7';
const OPAQUE_ORIGINS = ['null', 'file://'] as const;
function corsHeaders(response: RawResponse): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(response.headers).filter(([name]) => name.startsWith('access-control-')),
  );
}

function expectForbiddenEnvelope(refused: RawResponse, message: unknown, code: string): void {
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
    body: { code, message },
  });
}

const SERVED_PUBLIC_CONTRACT = localV1ServedContract(
  new Set(['standard-profile', 'comments-repository', 'namespace-repository']),
);

const LOCALLY_SERVED_CONTRACT = { ...SERVED_PUBLIC_CONTRACT, local: localServerContract };

describe('local /v1 boundary over the folder host', () => {
  let sandbox: FolderHostSandbox | undefined;
  let host: LocalFolderHost | undefined;
  let contentDir = '';

  beforeAll(async () => {
    sandbox = await makeFolderHostSandbox(
      { 'alpha.md': `# Alpha\n\n${SEEDED_BODY}\n` },
      'ok-public-api-boundary-',
    );
    contentDir = sandbox.folder;
    host = await sandbox.start({
      agentThreads: {
        globalDir: join(sandbox.home, '.openknowledge'),
        registry: new AcpRegistry({
          localDir: join(sandbox.folder, '.openknowledge', 'local'),
          log: getLogger('public-api-boundary-test'),
          fetchImpl: (async () => {
            throw new Error('the route sweep makes no registry requests');
          }) as typeof fetch,
        }),
      },
    });
    await vi.waitFor(
      async () => {
        const answered = await search();
        expect(answered.status, answered.body).toBe(200);
      },
      { timeout: 30_000, interval: 100 },
    );
  }, 60_000);

  afterAll(async () => {
    await sandbox?.close();
  });

  function port(): number {
    if (host === undefined) throw new Error('the folder host did not boot');
    return host.port;
  }

  function admittedOrigin(): string {
    return `http://127.0.0.1:${port()}`;
  }

  function readContent(headers: Record<string, string> = {}): Promise<RawResponse> {
    return rawRequest(port(), CONTENT_PATH, { headers });
  }

  function search(
    headers: Record<string, string> = {},
    body = JSON.stringify({ query: 'Alpha' }),
  ): Promise<RawResponse> {
    return rawRequest(port(), SEARCH_PATH, {
      method: 'QUERY',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  }

  const brainRoutes = [
    { label: 'document content read', send: readContent },
    { label: 'search', send: search },
  ] as const;

  test('a folder host omits unsupported procedures except document access, which refuses locally', async () => {
    if (host === undefined) throw new Error('the folder host did not boot');
    const { procedures: servedProcedures } = localV1Service(host.runtime.servedPublicApi);
    expect(servedProcedures.has('brains.documents.lookup')).toBe(true);
    const unsupported = Object.keys(LOCAL_V1_NOT_SERVED);
    const mounted = [...servedProcedures].filter((name) =>
      unsupported.some((prefix) => name === prefix || name.startsWith(`${prefix}.`)),
    );
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: host.url,
    });
    const brainId = 'local';
    const { id: documentId } = await api.brains.documents.lookup({ brainId, path: 'alpha.md' });
    const target = { brainId, documentId };
    const access = api.brains.documents.access;
    const userId = 'guest-a';
    const ifMatch = '"current"';
    const refusals = new Map<PublicApiProcedurePath, () => Promise<unknown>>([
      ['brains.documents.access.list', () => access.list(target)],
      ['brains.documents.access.get', () => access.get({ ...target, userId })],
      [
        'brains.documents.access.add',
        () => access.add({ ...target, grants: [{ userId, role: 'viewer' }] }),
      ],
      [
        'brains.documents.access.update',
        () => access.update({ ...target, generalAccess: 'restricted', ifMatch }),
      ],
      [
        'brains.documents.access.remove',
        () => access.remove({ params: { ...target, userId }, query: { ifMatch } }),
      ],
    ]);
    expect(mounted.filter((name) => !refusals.has(name))).toEqual([]);
    for (const [name, call] of refusals) {
      if (servedProcedures.has(name))
        await expect(call(), name).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  test('labels the operations this server answers by their templates and every other operation /v1/*', async () => {
    registryFixture.calls.length = 0;
    const info = vi.spyOn(PinoLogger.prototype, 'info');
    try {
      const operations = listPublicApiProcedures({
        ...publicApiContract,
        local: LOCALLY_SERVED_CONTRACT.local,
      }).flatMap(({ route }, index) =>
        ['', '/'].map((trailing) => ({
          method: route.method,
          path: `${concretePath(route.path)}${trailing}`,
          requestId: `route-label-${index}${trailing === '' ? '' : '-trailing-slash'}`,
          template: route.path,
          route: '/v1/*',
        })),
      );
      for (const operation of operations) {
        const answer = await rawRequest(port(), operation.path, {
          method: operation.method,
          headers: { 'content-type': 'application/json', 'x-request-id': operation.requestId },
          body: ['GET', 'DELETE'].includes(operation.method) ? undefined : '{}',
        });
        const unrouted = answer.status === 404 && answer.body.includes('"Route not found"');
        if (!unrouted) operation.route = operation.template;
      }
      const answered = operations
        .filter(({ route }) => route !== '/v1/*')
        .map(({ method, route }) => `${method} ${route}`);
      expect(answered).toEqual(
        expect.arrayContaining([
          'GET /v1/brains/{brainId}/documents/content',
          'QUERY /v1/brains/{brainId}/search',
          ...listPublicApiProcedures({ local: LOCALLY_SERVED_CONTRACT.local }).map(
            ({ route }) => `${route.method} ${route.path}`,
          ),
        ]),
      );
      expect(answered).not.toContain('GET /v1/brains/{brainId}/members');
      expect(answered).not.toContain('GET /v1/workspaces');
      expect(
        operations
          .filter(({ path }) => path.startsWith('/v1/brains/'))
          .filter(
            ({ path }) => path.endsWith('/documents/content/') || path.endsWith('/local/search/'),
          )
          .map(({ method, path, route }) => `${method} ${path} ${route}`),
      ).toEqual([
        'GET /v1/brains/local/documents/content/ /v1/brains/{brainId}/documents/content',
        'QUERY /v1/brains/local/search/ /v1/brains/{brainId}/search',
      ]);
      expect(answered.length).toBeLessThan(operations.length);
      expect(registryFixture.calls).toEqual([
        { url: 'https://www.skills.sh/', rsc: '1', redirect: 'manual' },
        { url: 'https://www.skills.sh/', rsc: '1', redirect: 'manual' },
      ]);
      const routeOf = (requestId: string) =>
        info.mock.calls
          .map(([fields]) => fields as unknown as Record<string, unknown>)
          .find((fields) => fields?.event === 'api.access' && fields.requestId === requestId)
          ?.route;
      const routed = operations.filter(({ route }) => route !== '/v1/*');
      await vi.waitFor(() =>
        expect(routed.every(({ requestId }) => routeOf(requestId) !== undefined)).toBe(true),
      );
      expect(routed.map(({ method, requestId }) => `${method} ${routeOf(requestId)}`)).toEqual(
        routed.map(({ method, route }) => `${method} ${route}`),
      );
      expect(
        operations
          .filter(({ route }) => route === '/v1/*')
          .map(({ requestId }) => routeOf(requestId))
          .filter((route) => route !== undefined && route !== '/v1/*'),
      ).toEqual([]);
      await vi.waitFor(() => {
        const unlogged = operations
          .filter(({ route, requestId }) => route === '/v1/*' && routeOf(requestId) !== '/v1/*')
          .map(({ method, path }) => `${method} ${path}`);
        expect(
          unlogged,
          `${unlogged.length} operations logged no access line: ${unlogged.join(', ')}`,
        ).toEqual([]);
      });
    } finally {
      info.mockRestore();
    }
  });

  test('same-origin document reads and searches succeed with a request ID', async () => {
    const read = await readContent();
    expect(read.status).toBe(200);
    expect((JSON.parse(read.body) as { content: string }).content).toContain(SEEDED_BODY);
    expect(read.headers['x-request-id']).toMatch(UUID);

    const found = await search();
    expect(found.status).toBe(200);
    const results = JSON.parse(found.body) as { items: { path: string }[] };
    expect(results.items.some((result) => result.path.includes('alpha'))).toBe(true);
    expect(found.headers['x-request-id']).toMatch(UUID);
  });

  test('a same-origin brain read answers the local brain and its folder', async () => {
    const read = await rawRequest(port(), '/v1/brains/local');
    expect({
      status: read.status,
      contentType: read.headers['content-type'],
      requestId: read.headers['x-request-id'],
      body: JSON.parse(read.body),
    }).toEqual({
      status: 200,
      contentType: 'application/json',
      requestId: expect.stringMatching(UUID),
      body: {
        kind: 'local',
        id: host?.localBrain.project.projectId,
        name: basename(contentDir),
        alias: 'notes',
        description: '',
        folder: realpathSync(contentDir),
      },
    });

    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: `http://127.0.0.1:${port()}`,
    });
    expect(await api.brains.get({ brainId: 'local' })).toEqual(JSON.parse(read.body));
  });

  test('a new name and alias persist across server restarts', async () => {
    const owned = await makeFolderHostSandbox();
    try {
      const first = await owned.start();
      const brainId = first.localBrain.project.projectId;
      const metadata = join(first.localBrain.project.stateDirectory, 'local.json');
      const original = await readFile(metadata, 'utf8');
      expect(JSON.parse(original).alias).toBe('notes');
      const local = {
        kind: 'local',
        id: brainId,
        alias: 'notes',
        description: '',
        folder: first.localBrain.project.folder,
      };
      const rename = (body: unknown) =>
        fetch(`${first.url}/v1/brains/${brainId}`, {
          method: 'PATCH',
          headers: {
            'openknowledge-connection-type': 'cli',
            origin: first.url,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      for (const name of ['First', 'Q4: Plan', 'Q4: Plan']) {
        const answer = await rename({ name: `  ${name}  ` });
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ ...local, name });
      }
      for (const body of [{ name: '  ' }, { name: 'a'.repeat(121) }])
        expect((await rename(body)).status).toBe(400);
      const expected = {
        ...local,
        name: 'Other',
        alias: 'other',
        description: 'Field runbooks',
      };
      const aliasChange = await rename({
        name: 'Other',
        alias: 'other',
        description: '  Field runbooks  ',
      });
      expect({ status: aliasChange.status, body: await aliasChange.json() }).toEqual({
        status: 200,
        body: expected,
      });
      expect(
        await (
          await fetch(`${first.url}/v1/brains/local`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          })
        ).json(),
      ).toEqual(expected);
      await first.close();
      const second = await owned.start();
      expect(
        await (
          await fetch(`${second.url}/v1/brains/local`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          })
        ).json(),
      ).toEqual(expected);
      expect(JSON.parse(await readFile(metadata, 'utf8')).alias).toBe('other');
    } finally {
      await owned.close();
    }
  });

  test('the local OpenAPI document answers a same-origin read', async () => {
    const document = await rawRequest(port(), '/v1/local/openapi.json');
    expect(document.status).toBe(200);
    expect(document.headers['cache-control']).toBe('public, max-age=300');
    expect(
      Object.keys((JSON.parse(document.body) as { paths: Record<string, unknown> }).paths),
    ).toContain('/v1/local/metrics/reconciliation');
  });

  test('a loopback-only local procedure answers the loopback client', async () => {
    const presence = await rawRequest(port(), '/v1/local/metrics/agent-presence');
    expect({ status: presence.status, body: JSON.parse(presence.body) }).toEqual({
      status: 200,
      body: { presence: expect.any(Object) },
    });
  });

  test.each(brainRoutes)('$label echoes a valid inbound request ID', async ({ send }) => {
    const echoed = await send({ 'x-request-id': 'boundary-req.1' });
    expect(echoed.status).toBe(200);
    expect(echoed.headers['x-request-id']).toBe('boundary-req.1');

    const replaced = await send({ 'x-request-id': 'not a valid id' });
    expect(replaced.status).toBe(200);
    expect(replaced.headers['x-request-id']).toMatch(UUID);
  });

  test.each(brainRoutes)('$label refuses a rebound Host header', async ({ send }) => {
    const refused = await send({ host: `attacker.example:${port()}` });
    expectForbiddenEnvelope(
      refused,
      `Host header not allowed. ${HOST_NOT_ADMITTED_REMEDIATION}`,
      'HOST_NOT_ALLOWED',
    );
    expect(refused.body).not.toContain(SEEDED_BODY);
    expect(refused.body).not.toContain('results');
    expect(refused.body).not.toContain('attacker.example');
  });

  test.each(brainRoutes)('$label refuses a cross-site Origin', async ({ send }) => {
    const refused = await send({ origin: CROSS_SITE_ORIGIN });
    expectForbiddenEnvelope(refused, ORIGIN_REFUSAL, 'INVALID_ORIGIN');
    expect(refused.body).not.toContain(SEEDED_BODY);
    expect(refused.body).not.toContain('evil.example');
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();
  });

  test.each(brainRoutes)('$label refuses a forwarded request', async ({ send }) => {
    const refused = await send({ 'x-forwarded-for': FORWARDED_FOR });
    expectForbiddenEnvelope(
      refused,
      expect.stringMatching(/^Proxied request refused: /),
      'HOST_NOT_ALLOWED',
    );
    expect(refused.body).not.toContain(SEEDED_BODY);
    expect(refused.body).not.toContain(FORWARDED_FOR);
  });

  test('a refusal echoes a valid inbound request ID', async () => {
    const crossSite = await readContent({ origin: CROSS_SITE_ORIGIN, 'x-request-id': 'refused.1' });
    const forwarded = await readContent({
      'x-forwarded-for': FORWARDED_FOR,
      'x-request-id': 'refused.2',
    });
    expect(
      [crossSite, forwarded].map((refused) => [refused.status, refused.headers['x-request-id']]),
    ).toEqual([
      [403, 'refused.1'],
      [403, 'refused.2'],
    ]);
  });

  test('a cross-site urlencoded form POST to search is refused', async () => {
    const refused = await rawRequest(port(), SEARCH_PATH, {
      method: 'POST',
      headers: {
        origin: CROSS_SITE_ORIGIN,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'query=Alpha',
    });
    expectForbiddenEnvelope(refused, ORIGIN_REFUSAL, 'INVALID_ORIGIN');
    expect(refused.body).not.toContain('results');
  });

  test('the first-party client reads a cross-site refusal as a defined INVALID_ORIGIN', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: `http://127.0.0.1:${port()}`,
      headers: { origin: CROSS_SITE_ORIGIN },
    });
    const outcomes = await Promise.allSettled([
      api.brains.documents.content.lookup({ brainId: 'local', path: 'alpha.md' }),
      api.brains.search({ brainId: 'local', query: 'Alpha' }),
    ]);
    const refusals = outcomes.map((outcome) => {
      if (outcome.status === 'fulfilled') return outcome;
      const { code, defined, message } = outcome.reason as Record<string, unknown>;
      return { code, defined, message };
    });
    const forbidden = { code: 'INVALID_ORIGIN', defined: true, message: ORIGIN_REFUSAL };
    expect(refusals).toEqual([forbidden, forbidden]);
  });

  test('an /api read from a cross-site Origin is refused before it runs, with no CORS grant', async () => {
    const refused = await rawRequest(port(), '/api/skills', {
      headers: { origin: CROSS_SITE_ORIGIN },
    });
    expect({ status: refused.status, cors: corsHeaders(refused) }).toEqual({
      status: 403,
      cors: {},
    });
    expect(refused.body).not.toContain(SEEDED_BODY);
  });

  test.each<{ label: string; headers: Record<string, string>; type: string }>([
    {
      label: 'a rebound Host header',
      headers: { host: 'attacker.example' },
      type: 'urn:openknowledge:error:host-not-allowed',
    },
    {
      label: 'a forwarded request',
      headers: { 'x-forwarded-for': FORWARDED_FOR },
      type: 'urn:openknowledge:error:host-not-allowed',
    },
  ])('an /api read keeps problem details for $label', async ({ headers, type }) => {
    const refused = await rawRequest(port(), '/api/skills', { headers });
    expect(refused.status).toBe(403);
    expect(refused.headers['content-type']).toBe('application/problem+json');
    expect(parseProblem(refused.body)).toMatchObject({ type, status: 403 });
    expect(refused.body).not.toContain(SEEDED_BODY);
  });

  test.each([
    { label: 'the local OpenAPI document', path: '/v1/local/openapi.json', method: 'GET' },
  ])('$label answers an admitted CORS preflight', async ({ path, method }) => {
    const preflight = await rawRequest(port(), path, {
      method: 'OPTIONS',
      headers: {
        origin: admittedOrigin(),
        'access-control-request-method': method,
        'access-control-request-headers': 'content-type, x-request-id',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(admittedOrigin());
    expect(preflight.headers.vary).toContain('Origin');
    const allowedHeaders = String(preflight.headers['access-control-allow-headers']).toLowerCase();
    expect(allowedHeaders).toContain('content-type');
    expect(allowedHeaders).toContain('x-request-id');
    const allowedMethods = String(preflight.headers['access-control-allow-methods']).split(', ');
    const servedMethods = new Set(
      listPublicApiProcedures(LOCALLY_SERVED_CONTRACT).map((procedure) => procedure.route.method),
    );
    expect(servedMethods.size).toBeGreaterThan(0);
    expect(new Set(allowedMethods)).toEqual(new Set([...servedMethods, 'OPTIONS']));
    expect(preflight.headers['x-request-id']).toMatch(UUID);
  });

  test.each([
    { label: 'a document content read', path: CONTENT_PATH, status: 404 },
    { label: 'the OpenAPI document', path: '/v1/openapi.json', status: 200 },
    { label: 'the local OpenAPI document', path: '/v1/local/openapi.json', status: 200 },
  ])('a HEAD request for $label answers $status and changes nothing', async ({ path, status }) => {
    const before = await rawRequest(port(), path);
    const head = await rawRequest(port(), path, { method: 'HEAD' });
    expect({ status: head.status, body: head.body }).toEqual({ status, body: '' });
    expect(await rawRequest(port(), path)).toMatchObject({
      status: before.status,
      body: before.body,
    });
  });

  const hostRoutes = [
    {
      label: 'the reconciliation counters',
      send: (headers: Record<string, string>) =>
        rawRequest(port(), '/v1/local/metrics/reconciliation', { headers }),
    },
  ] as const;

  test.each(hostRoutes)('$label from an admitted origin carries CORS headers', async ({ send }) => {
    const admitted = await send({ origin: admittedOrigin() });
    expect(admitted.status).toBe(200);
    expect(admitted.headers['access-control-allow-origin']).toBe(admittedOrigin());
    expect(admitted.headers['access-control-expose-headers']).toContain('x-request-id');
  });

  test.each([
    ...hostRoutes,
    {
      label: 'an unknown local route',
      send: (headers: Record<string, string>) =>
        rawRequest(port(), '/v1/local/no-such-surface', { headers }),
    },
  ])(
    '$label from an admitted origin exposes Retry-After, Deprecation and Sunset to scripts',
    async ({ send }) => {
      const admitted = await send({ origin: admittedOrigin() });
      const exposed = String(admitted.headers['access-control-expose-headers'])
        .split(',')
        .map((name) => name.trim().toLowerCase());
      expect({
        allowOrigin: admitted.headers['access-control-allow-origin'],
        exposed,
      }).toEqual({
        allowOrigin: admittedOrigin(),
        exposed: expect.arrayContaining(['x-request-id', 'retry-after', 'deprecation', 'sunset']),
      });
    },
  );

  test('a document read from the null origin is refused before it runs, with no CORS grant', async () => {
    const read = await readContent({ origin: 'null' });
    expect({
      status: read.status,
      cors: corsHeaders(read),
      body: JSON.parse(read.body),
    }).toEqual({
      status: 403,
      cors: {},
      body: { code: 'INVALID_ORIGIN', message: OPAQUE_ORIGIN_REFUSAL },
    });
    expect(read.body).not.toContain(SEEDED_BODY);
  });

  test('a document read from the file:// origin is refused, with no CORS grant', async () => {
    const read = await readContent({ origin: 'file://' });
    expect({ status: read.status, cors: corsHeaders(read) }).toEqual({ status: 403, cors: {} });
  });

  test.each(
    OPAQUE_ORIGINS.flatMap((origin) => [
      { origin, method: 'QUERY', path: SEARCH_PATH },
      { origin, method: 'DELETE', path: '/v1/brains/local/comments/thread-1' },
    ]),
  )(
    'a $method preflight from the opaque origin $origin gets no CORS grant',
    async ({ origin, method, path }) => {
      const preflight = await rawRequest(port(), path, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': method,
          'access-control-request-headers': 'content-type',
        },
      });
      expect({ status: preflight.status, cors: corsHeaders(preflight) }).toEqual({
        status: 403,
        cors: {},
      });
    },
  );

  test('an unknown brain route falls through to the local API not-found answer', async () => {
    const missing = await rawRequest(port(), '/v1/brains/local/no-such-surface');
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body)).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Route not found',
    });
    expect(missing.headers['x-request-id']).toMatch(UUID);
  });
});
