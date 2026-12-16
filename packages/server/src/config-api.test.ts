import { describe, expect, test } from 'vitest';
import { createConfigApi } from './config-api.ts';
import { CONFIG_CREDENTIALS } from './config-api-contract.ts';
import { createConfigApiOpenApiDocument } from './config-api-openapi.ts';
import { expectValidOpenApi31Document } from './http/api-openapi.test-helper.ts';

const config = {
  collabUrl: 'ws://localhost:5173/collab',
  previewUrl: null,
  port: 5173,
  singleFile: false,
  runtimeProfile: 'store-backed' as const,
};

describe('config API operations', () => {
  test('GET /api/config validates and serves the provider payload', async () => {
    const app = createConfigApi({
      config: () => config,
    });
    const response = await app.request('/api/config');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.json()).toEqual(config);
  });

  test('HEAD /api/config keeps the GET headers and omits the body', async () => {
    const calls: string[] = [];
    const app = createConfigApi({
      config: () => {
        calls.push('config');
        return config;
      },
    });
    const response = await app.request('/api/config', { method: 'HEAD' });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe('');
    expect(calls).toEqual(['config']);
  });

  test('HEAD validates the config provider and strips error bodies', async () => {
    const failures: unknown[] = [];
    const app = createConfigApi({
      config: () => ({ ...config, port: '5173' }),
      onProblem: (failure) => failures.push(failure),
    });
    const response = await app.request('/api/config', { method: 'HEAD' });

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
    expect(failures).toContainEqual(
      expect.objectContaining({
        operation: 'config',
        problem: expect.objectContaining({ status: 500 }),
        request: expect.any(Request),
      }),
    );
  });

  test('unsupported methods on /api/config return RFC Problem Details and Allow', async () => {
    const app = createConfigApi({ config: () => config });
    const response = await app.request('/api/config', { method: 'POST' });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:method-not-allowed',
      title: 'Method not allowed.',
      status: 405,
    });
  });

  test('invalid config provider output returns a 500 Problem Details response', async () => {
    const failures: unknown[] = [];
    const app = createConfigApi({
      config: () => ({ ...config, port: '5173' }),
      onProblem: (failure) => failures.push(failure),
    });
    const response = await app.request('/api/config');

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:internal',
      title: 'Internal server error.',
      status: 500,
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        operation: 'config',
        problem: expect.objectContaining({ status: 500 }),
        request: expect.any(Request),
      }),
    );
  });

  test('OPTIONS answers preflight without reflecting an unadmitted origin or invoking providers', async () => {
    let calls = 0;
    const app = createConfigApi({
      config: () => {
        calls += 1;
        return config;
      },
    });
    const response = await app.request('/api/config', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example' },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-methods')).toContain('GET');
    expect(response.headers.get('access-control-allow-methods')).toContain('HEAD');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(calls).toBe(0);
  });
});

describe('config API OpenAPI generation', () => {
  test('is a valid OpenAPI 3.1 document', () => {
    expectValidOpenApi31Document(createConfigApiOpenApiDocument());
  });

  test('OpenAPI 3.1 comes from the bootstrap GET and HEAD registrations', () => {
    const document = createConfigApiOpenApiDocument();

    expect(document.openapi).toBe('3.1.0');
    expect(Object.keys(document.paths ?? {})).toEqual(['/api/config']);
    expect(Object.keys(document.paths?.['/api/config'] ?? {})).toEqual(['get', 'head']);
    for (const operation of [
      document.paths?.['/api/config']?.get,
      document.paths?.['/api/config']?.head,
    ]) {
      expect(operation?.security).toBeUndefined();
      expect(operation?.description).toContain(CONFIG_CREDENTIALS);
    }
    expect(document.paths?.['/api/config']?.head?.responses).toMatchObject({
      400: { $ref: '#/components/responses/InvalidRequestHeaders' },
      403: { $ref: '#/components/responses/ForbiddenHeaders' },
      500: { $ref: '#/components/responses/InternalServerErrorHeaders' },
    });
    expect(document.paths?.['/api/config']?.get?.description).toContain(
      'Other methods return 405 with Allow: GET, HEAD',
    );
    expect(document.paths?.['/api/config']?.get?.responses?.['405']).toEqual({
      $ref: '#/components/responses/MethodNotAllowed',
    });
    expect(document.components?.responses?.Forbidden).toMatchObject({
      description: 'Ingress admission rejected the host, origin, or loopback address.',
    });
    expect(document.components?.responses?.InternalServerErrorHeaders).not.toHaveProperty(
      'content',
    );
    expect(document.components?.responses?.InvalidRequestHeaders).not.toHaveProperty('content');
    expect(document.paths?.['/api/config']?.get?.responses).not.toHaveProperty('415');
    expect(document.paths?.['/api/config']?.get?.responses?.['200']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ConfigBootstrap' } } },
    });
    expect(document.components?.schemas?.ConfigBootstrap).toMatchObject({
      properties: {
        agentThreads: { type: 'boolean', description: expect.stringContaining('unknown') },
      },
      required: expect.arrayContaining([
        'collabUrl',
        'previewUrl',
        'port',
        'singleFile',
        'runtimeProfile',
      ]),
    });
    for (const path of Object.values(document.paths ?? {})) {
      expect(path.get?.responses?.['500']).toEqual({
        $ref: '#/components/responses/InternalServerError',
      });
    }
    expect(document.components?.responses?.InternalServerError).toMatchObject({
      content: {
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      },
    });
    expect(Object.keys(document.components?.schemas ?? {})).toEqual(
      expect.arrayContaining(['ConfigBootstrap', 'ProblemDetails']),
    );
    const json = JSON.stringify(document);
    expect(json.match(/\^urn:openknowledge:error:/g)).toHaveLength(1);
    for (const match of json.matchAll(/"\$ref":"#\/([^"\s]+)"/g)) {
      const resolved = match[1]
        .split('/')
        .reduce<unknown>(
          (value, key) =>
            value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined,
          document,
        );
      expect(resolved, match[0]).toBeDefined();
    }
  });
});

test.each(['GET', 'HEAD'])(
  'config %s preserves ignored query and original provider request',
  async (method) => {
    let url: string | undefined;
    const app = createConfigApi({
      config: (request) => {
        url = request.url;
        return config;
      },
    });
    const response = await app.request('/api/config?ignored=one&ignored=two', { method });
    expect(response.status).toBe(200);
    expect(url).toContain('?ignored=one&ignored=two');
    if (method === 'HEAD') expect(await response.text()).toBe('');
  },
);

test('validates the optional collaboration lifecycle capability', async () => {
  const valid = createConfigApi({
    config: () => ({ ...config, suspendHiddenCollaboration: true }),
  });
  expect(await (await valid.request('/api/config')).json()).toMatchObject({
    suspendHiddenCollaboration: true,
  });
  const invalid = createConfigApi({
    config: () => ({ ...config, suspendHiddenCollaboration: 'true' }),
  });
  expect((await invalid.request('/api/config')).status).toBe(500);
  const head = await invalid.request('/api/config', { method: 'HEAD' });
  expect(head.status).toBe(500);
  expect(await head.text()).toBe('');
});

test('validates the optional collaboration liveness capability', async () => {
  const valid = createConfigApi({
    config: () => ({ ...config, collabLiveness: 'ping' }),
  });
  expect(await (await valid.request('/api/config')).json()).toMatchObject({
    collabLiveness: 'ping',
  });
  const invalid = createConfigApi({
    config: () => ({ ...config, collabLiveness: 'pong' }),
  });
  expect((await invalid.request('/api/config')).status).toBe(500);
});
