import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import type { PublicApiRouteLabels } from '../public-api/host.ts';
import { consoleRuntimeLoggerFactory, setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { rawRequest } from '../synthetic-http.test-helper.ts';
import { respondForbidden } from './api-boundary.ts';
import { recordRefusedPublicApiAccess } from './public-api-node.ts';

const records: { level: string; data: Record<string, unknown> }[] = [];
let server: Server | undefined;

beforeEach(() => {
  records.length = 0;
  const record = (level: string) => (data: unknown) =>
    records.push({ level, data: data as Record<string, unknown> });
  setRuntimeLoggerFactory(() => ({
    error: record('error'),
    warn: record('warn'),
    info: record('info'),
    debug: record('debug'),
  }));
});

afterEach(async () => {
  setRuntimeLoggerFactory(consoleRuntimeLoggerFactory);
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function refusingHost(routes: PublicApiRouteLabels): Promise<number> {
  server = createServer((request, response) => {
    const started = Date.now();
    respondForbidden(request, response, 'host-not-allowed', 'Refused.', {
      handler: 'test',
    });
    recordRefusedPublicApiAccess(request, response, { started, routes });
  });
  return (await listenOnLoopback(server)).port;
}

test('a refused request whose route cannot be labeled still writes its access line, as /v1/*', async () => {
  const port = await refusingHost({
    routeLabel: () => Promise.reject(new Error('labeler failed')),
  });

  const response = await rawRequest(port, '/v1/brains/p/documents');

  expect(response.status).toBe(403);
  await vi.waitFor(() =>
    expect(records.filter(({ data }) => data.event === 'api.access')).toHaveLength(1),
  );
  expect(records.filter(({ level }) => level !== 'debug')).toEqual(
    expect.arrayContaining([
      {
        level: 'info',
        data: {
          event: 'api.access',
          requestId: response.headers['x-request-id'],
          method: 'GET',
          route: '/v1/*',
          status: 403,
          durationMs: expect.any(Number),
        },
      },
      {
        level: 'error',
        data: expect.objectContaining({
          err: expect.objectContaining({ message: 'labeler failed' }),
          requestId: response.headers['x-request-id'],
        }),
      },
    ]),
  );
});

test('a refused request is labeled from the path dispatch would match, dot segments resolved', async () => {
  const port = await refusingHost({
    routeLabel: async (method, pathname) =>
      method === 'GET' && pathname === '/v1/brains/p/documents'
        ? '/v1/brains/{brainId}/documents'
        : undefined,
  });

  const response = await rawRequest(port, '/v1/brains/p/comments/../documents');

  expect(response.status).toBe(403);
  await vi.waitFor(() =>
    expect(records.map(({ data }) => data).filter((data) => data.event === 'api.access')).toEqual([
      expect.objectContaining({ route: '/v1/brains/{brainId}/documents', status: 403 }),
    ]),
  );
});
