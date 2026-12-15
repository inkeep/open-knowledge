import { createServer, request as httpRequest } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createPipelineFixture } from './validated-operation.test-helper.ts';

const httpGlobalsBefore = { Request: globalThis.Request, Response: globalThis.Response };
const server = createServer(
  getRequestListener(createPipelineFixture().fetch, { overrideGlobalObjects: false }),
);
let baseUrl: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

describe('validated operation over Node HTTP', () => {
  test("preserves the shared worker's HTTP constructors", () => {
    expect({ Request: globalThis.Request, Response: globalThis.Response }).toEqual(
      httpGlobalsBefore,
    );
  });

  test('validates params, query, headers, body and selected 201 output before returning JSON', async () => {
    const response = await fetch(`${baseUrl}/items/7?multiplier=3`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client': 'pipeline-test' },
      body: '{"name":"demo","count":2}',
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.json()).toEqual({ id: 7, count: 6, label: 'demo' });
  });

  test.each([
    ['/items/no', '{}', {}, 400],
    ['/items/1?multiplier=no', '{}', {}, 400],
    ['/items/1', '{}', { 'x-client': 'wrong' }, 400],
    ['/items/1', '{', {}, 400],
    ['/items/1', '{"name":"demo","count":0}', {}, 400],
    ['/items/1', '{}', { 'content-type': 'text/plain' }, 415],
    ['/items/1', 'x'.repeat(129), {}, 413],
    ['/items/1', '{"name":"demo","count":2}', { 'x-failure': 'provider' }, 500],
    ['/items/1', '{"name":"demo","count":2}', { 'x-failure': 'output' }, 500],
  ] as const)(
    'returns classified Problem Details for %s %s %o',
    async (path, body, extra, status) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-client': 'pipeline-test', ...extra },
        body,
      });
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toBe('application/problem+json');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const problem = await response.json();
      expect(problem).toMatchObject({ status, instance: expect.stringMatching(/^urn:uuid:/) });
      expect(JSON.stringify(problem)).not.toContain('private');
    },
  );

  test('bounds a stalled chunked HTTP body with a 408 response', async () => {
    const result = await new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          `${baseUrl}/items/1`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-client': 'pipeline-test' },
          },
          (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
              body += chunk;
            });
            response.on('end', () => {
              request.destroy();
              resolve({ status: response.statusCode, body });
            });
            response.on('error', reject);
          },
        );
        request.on('error', reject);
        request.write('{');
      },
    );
    expect(result.status).toBe(408);
    expect(JSON.parse(result.body)).toMatchObject({ status: 408 });
  });
});
