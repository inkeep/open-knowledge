import { createServer } from 'node:http';
import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { brainOwnership, createBrainPublicApiHandler } from '../public-api/brain-authorization.ts';
import { createPublicApiPolicyHandler, publicApiRouteNotFound } from '../public-api/handler.ts';
import { consoleRuntimeLoggerFactory, setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { type RawResponse, rawRequest } from '../synthetic-http.test-helper.ts';
import { createPublicApiNodeHandler } from './public-api-node.ts';

const SECRET = 'SENTINEL-request-id-log /Users/someone/private';
const INVALID_ID = 'bad id <x>';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fail(): never {
  throw new Error(SECRET);
}

const documents = implement({
  brains: { documents: publicApiContract.brains.documents },
}).$context<{ request: Request }>();
const documentsAuthorization = documents.middleware(({ next }) => next());
const ownedDocuments = documents
  .use(documentsAuthorization)
  .use(brainOwnership({ projectId: 'p' }));
const brainApi = createBrainPublicApiHandler(
  documents.router({
    brains: {
      documents: {
        get: ownedDocuments.brains.documents.get.handler(fail),
        lookup: ownedDocuments.brains.documents.lookup.handler(fail),
        content: {
          get: ownedDocuments.brains.documents.content.get.handler(fail),
          lookup: ownedDocuments.brains.documents.content.lookup.handler(fail),
        },
      },
    },
  }),
  documentsAuthorization,
);

const settings = implement({
  me: { settings: { get: publicApiContract.me.settings.get } },
}).$context<{ request: Request }>();
const settingsApi = createPublicApiPolicyHandler(
  settings.router({ me: { settings: { get: settings.me.settings.get.handler(fail) } } }),
);

const handlerRecords: unknown[] = [];
const hostRecords: { fields: unknown; message: string }[] = [];

beforeEach(() => {
  handlerRecords.length = 0;
  hostRecords.length = 0;
  const record = (name: string) => (data: unknown) => {
    if (name === 'public-api') handlerRecords.push(data);
  };
  setRuntimeLoggerFactory((name) => ({
    error: record(name),
    warn: record(name),
    info: record(name),
    debug: record(name),
  }));
});

afterEach(() => {
  setRuntimeLoggerFactory(consoleRuntimeLoggerFactory);
});

async function listen(brainFetch: (request: Request) => Promise<Response | null>) {
  const log = {
    error: (fields: unknown, message: string) => hostRecords.push({ fields, message }),
    warn: () => {},
    info: () => {},
    debug: () => {},
    child: () => log,
  };
  const app = new Hono();
  app.all(
    '/v1/*',
    async (context) =>
      (await settingsApi.handle(context.req.raw, { request: context.req.raw })) ??
      publicApiRouteNotFound(),
  );
  const handler = createPublicApiNodeHandler(
    { app, routeLabel: settingsApi.routeLabel },
    {
      log: log as never,
      projectPublicApi: Object.assign(brainFetch, { routeLabel: async () => undefined }),
    },
  );
  const server = createServer((request, response) => {
    void handler(request, response).then((handled) => {
      if (handled) return;
      response.writeHead(418);
      response.end();
    });
  });
  const { port } = await listenOnLoopback(server);
  return {
    port,
    close: () =>
      new Promise<void>((resolvePromise, reject) => {
        server.close((err) => (err ? reject(err) : resolvePromise()));
      }),
  };
}

const SENT_IDS = [
  { label: 'no request id', headers: {} },
  { label: 'an invalid request id', headers: { 'x-request-id': INVALID_ID } },
] as const;

function responseInstance(response: RawResponse): string {
  const { data } = JSON.parse(response.body) as { data: { instance: string } };
  expect(data.instance).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
  return data.instance;
}

function responseId(response: RawResponse): string {
  const id = response.headers['x-request-id'];
  expect(id).toMatch(UUID);
  return String(id);
}

describe('a failing /v1 route on the Node listener logs the id its response carries', () => {
  let rig: Awaited<ReturnType<typeof listen>> | undefined;

  beforeAll(async () => {
    rig = await listen(async (request) =>
      new URL(request.url).pathname.startsWith('/v1/brains/')
        ? ((await brainApi.handle(request, { request })) ?? null)
        : null,
    );
  });

  afterAll(async () => {
    await rig?.close();
  });

  function port(): number {
    if (rig === undefined) throw new Error('listener did not start');
    return rig.port;
  }

  test.each(SENT_IDS)('a brain route sent $label', async ({ headers }) => {
    const response = await rawRequest(port(), '/v1/brains/p/documents/content?path=a.md', {
      headers,
    });
    expect(response.status).toBe(500);
    expect(handlerRecords).toStrictEqual([
      {
        procedure: 'brains.documents.content.lookup',
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
        requestId: responseId(response),
        instance: responseInstance(response),
        cause: { name: 'Error', stack: expect.any(String) },
      },
    ]);
    expect(JSON.stringify(handlerRecords)).not.toContain(SECRET);
  });

  test.each(SENT_IDS)('a route the host app serves sent $label', async ({ headers }) => {
    const response = await rawRequest(port(), '/v1/me/settings', { headers });
    expect(response.status).toBe(500);
    expect(handlerRecords).toStrictEqual([
      {
        procedure: 'me.settings.get',
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
        requestId: responseId(response),
        instance: responseInstance(response),
        cause: { name: 'Error', stack: expect.any(String) },
      },
    ]);
  });
});

describe('a throwing brain dispatch logs the bounded record with the response id', () => {
  let rig: Awaited<ReturnType<typeof listen>> | undefined;

  beforeAll(async () => {
    rig = await listen(async () => fail());
  });

  afterAll(async () => {
    await rig?.close();
  });

  test.each(SENT_IDS)('sent $label', async ({ headers }) => {
    if (rig === undefined) throw new Error('listener did not start');
    const response = await rawRequest(rig.port, '/v1/brains/p/files', { headers });
    expect(response.status).toBe(500);
    expect(hostRecords).toStrictEqual([
      {
        fields: {
          procedure: undefined,
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: responseId(response),
          instance: responseInstance(response),
          cause: { name: 'Error', stack: expect.any(String) },
        },
        message: 'project public API request failed',
      },
    ]);
    expect(JSON.stringify(hostRecords)).not.toContain(SECRET);
    expect(JSON.stringify(hostRecords)).not.toContain(INVALID_ID);
  });
});
