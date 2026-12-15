import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Document } from '@hocuspocus/server';
import { type AgentPresenceEntry, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import {
  AGENT_READ_BUDGETS_MS,
  localApiContract,
  localEndpointContract,
} from '@inkeep/openknowledge-core/local-api';
import { localApiOpenApiDocument } from '@inkeep/openknowledge-core/local-api-openapi';
import { listPublicApiProcedures } from '@inkeep/openknowledge-core/public-api';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { EffectValue } from './activity-log.ts';
import { BROADCASTER_EVICTION_MS } from './agent-presence.ts';
import { stampIngressContext } from './ingress-policy.ts';
import {
  inertDocumentsDeps,
  inertSkillsDeps,
  LOCAL_BRAIN_ID,
} from './local-server-api/procedure-rig.test-helper.ts';
import { createLocalServerApi, type LocalServerApiOptions } from './local-server-api.ts';
import { loggerFactory, type PinoLogger } from './logger.ts';
import { getMetrics, incrementReconcile, resetMetrics } from './metrics.ts';
import { createMutationGate } from './mutation-gate.ts';
import type { WatcherDecisionRecord } from './watcher-decisions.ts';

const watcherRing = vi.hoisted(() => ({ records: [] as WatcherDecisionRecord[] }));

vi.mock('./watcher-decisions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./watcher-decisions.ts')>();
  return {
    ...actual,
    getWatcherDecisionRingSnapshot: () => watcherRing.records.map((record) => ({ ...record })),
  };
});

const LOOPBACK = '127.0.0.1';
const EXTERNAL_PEER = '203.0.113.7';
const LOOPBACK_PATHS = [
  '/v1/local/metrics/agent-presence',
  '/v1/local/metrics/agent-effects',
  '/v1/local/metrics/watcher-decisions',
];
const INGRESS_READ_PATHS = ['/v1/local/metrics/reconciliation'];
const CLIENT_LOGS_PATH = '/v1/local/client-logs/submit';

interface CapturedLog {
  readonly log: PinoLogger;
  readonly warns: string[];
  readonly errors: { fields: unknown; message: string | undefined }[];
}

function capturingLog(): CapturedLog {
  const warns: string[] = [];
  const errors: { fields: unknown; message: string | undefined }[] = [];
  const log = {
    warn: (_fields: unknown, message?: string) => {
      if (typeof message === 'string') warns.push(message);
    },
    error: (fields: unknown, message?: string) => {
      errors.push({ fields, message });
    },
    debug() {},
    info() {},
    trace() {},
    fatal() {},
  } as unknown as PinoLogger;
  return { log, warns, errors };
}

let fixtureRoot: string;

beforeAll(() => {
  fixtureRoot = mkdtempSync(resolve(tmpdir(), 'ok-local-server-api-'));
});

afterAll(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

afterEach(() => {
  watcherRing.records = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function passthroughGate() {
  return createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() });
}

function buildApi(
  overrides: Partial<Omit<LocalServerApiOptions, 'semantics'>> & {
    semantics?: Partial<LocalServerApiOptions['semantics']>;
  } = {},
) {
  const { semantics, ...rest } = overrides;
  const { log } = capturingLog();
  const hocuspocus = { documents: new Map<string, Document>() };
  return createLocalServerApi({
    projectId: LOCAL_BRAIN_ID,
    log,
    hocuspocus,
    agentPresenceBroadcaster: undefined,
    documents: inertDocumentsDeps(),
    agents: {
      log,
      contentDir: fixtureRoot,
      projectDir: undefined,
      homeDirOverride: fixtureRoot,
      getPrincipal: undefined,
      acpRegistry: undefined,
      acpHarnessAvailability: async () => ({}),
      installedAgentsCache: {
        probeAll: async () => ({ claude: false, codex: false, cursor: false }),
        probeWithCache: async () => false,
      },
      agentIntegrations: undefined,
    },
    skills: inertSkillsDeps(),
    ...rest,
    semantics: {
      mutations: passthroughGate(),
      principalScope: undefined,
      ...semantics,
    },
  });
}

function peer(remoteAddress: string): IncomingMessage {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress });
  return new IncomingMessage(socket);
}

interface CallInit {
  readonly method?: string;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly incoming?: IncomingMessage | null;
}

async function call(api: ReturnType<typeof buildApi>, path: string, init: CallInit = {}) {
  const request = new Request(`http://127.0.0.1${path}`, {
    method: init.method ?? 'GET',
    ...(init.headers === undefined ? {} : { headers: init.headers }),
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  const incoming = init.incoming === undefined ? peer(LOOPBACK) : init.incoming;
  const response = await api.app.fetch(request, incoming === null ? {} : { incoming });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: (text === '' ? undefined : JSON.parse(text)) as unknown,
  };
}

function postClientLogs(
  api: ReturnType<typeof buildApi>,
  body: unknown,
  init: Omit<CallInit, 'method' | 'body'> = {},
) {
  return call(api, CLIENT_LOGS_PATH, {
    ...init,
    method: 'POST',
    headers: { 'content-type': 'application/json', ...init.headers },
    body: JSON.stringify(body),
  });
}

describe('local server API routing', () => {
  test('every read budget names a read procedure of the local contract', () => {
    const reads = new Set(
      listPublicApiProcedures(localApiContract)
        .filter(({ meta }) => meta.effect === 'read')
        .map(({ route }) => route.operationId),
    );
    const budgets = Object.keys(AGENT_READ_BUDGETS_MS);

    expect(budgets).toEqual(
      expect.arrayContaining(['local_agents_catalog_get', 'local_agents_models_list']),
    );
    expect(budgets.filter((operationId) => !reads.has(operationId))).toEqual([]);
  });

  test('GET /v1/local/openapi.json serves the local document with cache and CORS headers', async () => {
    const res = await call(buildApi(), '/v1/local/openapi.json');

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.body).toEqual(JSON.parse(JSON.stringify(localApiOpenApiDocument)));
  });

  test('an unknown /v1/local path answers the route-not-found envelope', async () => {
    const res = await call(buildApi(), '/v1/local/x');

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.body).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('an operation only the background process serves answers the route-not-found envelope', async () => {
    const api = buildApi();
    const endpointOnly = listPublicApiProcedures(localEndpointContract);
    expect(endpointOnly.length).toBeGreaterThan(0);
    for (const { route } of endpointOnly) {
      const res = await call(api, route.path, { method: route.method });
      expect(res.status, route.operationId).toBe(404);
      expect(res.body, route.operationId).toEqual({
        defined: false,
        code: 'NOT_FOUND',
        message: 'Route not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      });
    }
  });

  test('a wrong method on a local path answers route-not-found rather than 405', async () => {
    const res = await call(buildApi(), '/v1/local/metrics/reconciliation', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(res.body).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('every read answers 200 application/json to a loopback peer', async () => {
    const api = buildApi();
    for (const path of [...INGRESS_READ_PATHS, ...LOOPBACK_PATHS]) {
      const res = await call(api, path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toContain('application/json');
    }
  });

  test('a loopback-only procedure refuses a non-loopback peer with 403 Loopback required.', async () => {
    const api = buildApi();
    for (const path of LOOPBACK_PATHS) {
      const res = await call(api, path, { incoming: peer(EXTERNAL_PEER) });
      expect(res.status, path).toBe(403);
      expect(res.body, path).toEqual({
        defined: true,
        code: 'FORBIDDEN',
        message: 'Loopback required.',
        data: { type: 'urn:openknowledge:error:forbidden' },
      });
    }
  });

  test.each([
    ['cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['same-site', { 'sec-fetch-site': 'same-site' }],
    [
      'cross-site image',
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
    ],
    [
      'cross-site no-cors fetch',
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' },
    ],
    [
      'cross-site link navigation',
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-user': '?1',
      },
    ],
    [
      'same-site stylesheet',
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'style' },
    ],
  ])(
    'a read or loopback procedure refuses a %s request that sends no Origin',
    async (_site, headers) => {
      const api = buildApi();
      for (const path of [...INGRESS_READ_PATHS, ...LOOPBACK_PATHS]) {
        const res = await call(api, path, { incoming: Object.assign(peer(LOOPBACK), { headers }) });
        expect(res.status, path).toBe(403);
        expect(res.body, path).toEqual({
          defined: true,
          code: 'FORBIDDEN',
          message: 'A page on another origin sent this request.',
          data: { type: 'urn:openknowledge:error:forbidden' },
        });
      }
    },
  );

  test.each([
    ['no fetch metadata', {}],
    ['same-origin', { 'sec-fetch-site': 'same-origin' }],
    ['a typed address', { 'sec-fetch-site': 'none' }],
    [
      'an Origin the origin gate already judged',
      { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'the fetch shape of the desktop window, which sends no Origin but the connection type',
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        'openknowledge-connection-type': 'desktop',
      },
    ],
  ])('a read or loopback procedure admits a loopback request with %s', async (_label, headers) => {
    const api = buildApi();
    for (const path of [...INGRESS_READ_PATHS, ...LOOPBACK_PATHS]) {
      const res = await call(api, path, { incoming: Object.assign(peer(LOOPBACK), { headers }) });
      expect(res.status, path).toBe(200);
    }
  });

  test('a loopback-only procedure refuses when the peer is unknown', async () => {
    const api = buildApi();
    for (const path of LOOPBACK_PATHS) {
      const res = await call(api, path, { incoming: null });
      expect(res.status, path).toBe(403);
      expect(res.body, path).toMatchObject({ code: 'FORBIDDEN', message: 'Loopback required.' });
    }
  });

  test('a loopback-only procedure refuses a same-host proxy that forwards a remote client', async () => {
    const api = buildApi();
    const proxied = () =>
      Object.assign(peer(LOOPBACK), { headers: { 'x-forwarded-for': EXTERNAL_PEER } });
    for (const path of LOOPBACK_PATHS) {
      const res = await call(api, path, { incoming: proxied() });
      expect(res.status, path).toBe(403);
      expect(res.body, path).toEqual({
        defined: true,
        code: 'FORBIDDEN',
        message: 'Loopback required. This request carries forwarding headers, so a proxy sent it.',
        data: { type: 'urn:openknowledge:error:forbidden' },
      });
    }
    for (const path of INGRESS_READ_PATHS) {
      const res = await call(api, path, { incoming: proxied() });
      expect(res.status, path).toBe(200);
    }
  });

  test.each([
    [
      'a page on another site that sends its Origin',
      { origin: 'https://site.example.com', 'sec-fetch-site': 'cross-site' },
    ],
    ['an opaque Origin', { origin: 'null' }],
    ['a page that sends the file:// Origin', { origin: 'file://', 'sec-fetch-site': 'cross-site' }],
    [
      'a loopback page on another port',
      { host: '127.0.0.1:4100', origin: 'http://localhost:5173', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'a page on its port under another loopback spelling',
      { host: '127.0.0.1:4100', origin: 'http://localhost:4100', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'another custom scheme on a loopback host',
      { host: '127.0.0.1:4100', origin: 'tauri://localhost', 'sec-fetch-site': 'cross-site' },
    ],
  ])('a loopback-only procedure refuses %s', async (_label, headers) => {
    const api = buildApi();
    for (const path of LOOPBACK_PATHS) {
      const res = await call(api, path, {
        incoming: Object.assign(peer(LOOPBACK), { headers }),
      });
      expect(res.status, path).toBe(403);
      expect(res.body, path).toEqual({
        defined: true,
        code: 'FORBIDDEN',
        message: 'Loopback required. A page on another origin sent this request.',
        data: { type: 'urn:openknowledge:error:forbidden' },
      });
    }
  });

  test.each([
    [
      'its own page',
      { host: '127.0.0.1:4100', origin: 'http://127.0.0.1:4100', 'sec-fetch-site': 'same-origin' },
    ],
    [
      'the app origin',
      { host: '127.0.0.1:4100', origin: 'ok-app://localhost', 'sec-fetch-site': 'cross-site' },
    ],
    [
      'the desktop app, whose fetches send no Origin',
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'openknowledge-connection-type': 'desktop',
      },
    ],
  ])('a loopback-only procedure admits %s', async (_label, headers) => {
    const api = buildApi();
    for (const path of LOOPBACK_PATHS) {
      const res = await call(api, path, {
        incoming: Object.assign(peer(LOOPBACK), { headers }),
      });
      expect(res.status, path).toBe(200);
    }
  });

  test('a loopback-only procedure admits IPv6 and IPv4-mapped loopback peers', async () => {
    const api = buildApi();
    for (const address of ['::1', '::ffff:127.0.0.1', '127.0.0.2']) {
      for (const path of LOOPBACK_PATHS) {
        const res = await call(api, path, { incoming: peer(address) });
        expect(res.status, `${address} ${path}`).toBe(200);
      }
    }
  });

  test('an ingress procedure runs for a non-loopback peer, leaving peer admission to the node boundary', async () => {
    const api = buildApi();
    for (const path of INGRESS_READ_PATHS) {
      const res = await call(api, path, { incoming: peer(EXTERNAL_PEER) });
      expect(res.status, path).toBe(200);
    }
    const logs = await postClientLogs(
      api,
      { entries: [] },
      {
        incoming: peer(EXTERNAL_PEER),
      },
    );
    expect(logs).toMatchObject({ status: 200, body: { accepted: 0 } });
  });

  test('the store-backed runtime serves the brain, metrics and client-log procedures', async () => {
    const api = buildApi({});
    for (const path of [...INGRESS_READ_PATHS, ...LOOPBACK_PATHS])
      expect((await call(api, path)).status, path).toBe(200);
    expect(await postClientLogs(api, { entries: [] })).toMatchObject({
      status: 200,
      body: { accepted: 0 },
    });
  });

  test('a store-backed server that does not wire an unadmitted family answers its procedures with the store-backed refusal', async () => {
    const api = buildApi({
      documents: undefined,
    });
    expect((await call(api, '/v1/local/metrics/reconciliation')).status).toBe(200);
    for (const path of ['/v1/local/doc-notices']) {
      const res = await call(api, path);
      expect([res.status, res.body], path).toEqual([
        503,
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message: 'This feature is disabled in the store-backed runtime.',
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
      ]);
    }
  });

  test('a server that does not wire an admitted family fails to start', () => {
    const { log } = capturingLog();
    expect(() =>
      createLocalServerApi({
        projectId: LOCAL_BRAIN_ID,
        log,
        hocuspocus: { documents: new Map<string, Document>() },
        agentPresenceBroadcaster: undefined,
        semantics: {
          mutations: passthroughGate(),
          principalScope: undefined,
        },
      }),
    ).toThrow(/is admitted on the store-backed profile but this server does not serve it/);
  });
});

describe('metrics', () => {
  afterEach(() => {
    resetMetrics();
  });

  test('reconciliation serves the live reconciliation counters', async () => {
    incrementReconcile();
    incrementReconcile();

    const res = await call(buildApi(), '/v1/local/metrics/reconciliation');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(JSON.parse(JSON.stringify(getMetrics())));
    expect(res.body).toMatchObject({ reconcileCount: 2 });
  });

  test('agent-presence keeps only agents seen within the eviction window', async () => {
    const now = 1_800_000_000_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const entry = (ts: number): AgentPresenceEntry => ({
      displayName: 'Agent',
      icon: 'robot',
      color: '#123456',
      currentDoc: 'alpha',
      mode: 'writing',
      ts,
    });
    const presence: Record<string, AgentPresenceEntry> = {
      fresh: entry(now - 1),
      edge: entry(now - BROADCASTER_EVICTION_MS + 1),
      expired: entry(now - BROADCASTER_EVICTION_MS),
      stale: entry(now - BROADCASTER_EVICTION_MS * 3),
    };

    const res = await call(
      buildApi({ agentPresenceBroadcaster: { getPresenceMap: () => presence } }),
      '/v1/local/metrics/agent-presence',
    );

    expect(res.status).toBe(200);
    const published = {
      displayName: 'Agent',
      icon: 'robot',
      color: '#123456',
      currentDoc: 'alpha',
      mode: 'writing',
    };
    expect(res.body).toEqual({
      presence: {
        fresh: { ...published, lastSeenAt: '2027-01-15T07:59:59.999Z' },
        edge: { ...published, lastSeenAt: '2027-01-15T07:59:40.001Z' },
      },
    });
  });

  test('agent-presence without a broadcaster reports nobody present', async () => {
    const res = await call(buildApi(), '/v1/local/metrics/agent-presence');

    expect(res).toMatchObject({ status: 200, body: { presence: {} } });
  });

  function effect(
    sessionId: string,
    timestamp: number,
    delta: unknown,
    stored?: { insertedChars: number; deletedChars: number; truncated: boolean },
  ): EffectValue {
    return {
      sessionId,
      timestamp,
      delta: delta as EffectValue['delta'],
      agent_type: 'claude',
      color_seed: sessionId,
      ...stored,
    };
  }

  function documentWithEffects(name: string, effects: EffectValue[] | undefined): Document {
    const document = new Document(name, {}, { flushDelay: false });
    if (effects !== undefined) {
      const map = document.getMap<EffectValue>('agent-effects');
      effects.forEach((value, index) => {
        map.set(`effect-${index}`, value);
      });
    }
    return document;
  }

  test('agent-effects summarizes each document oldest first and orders documents by name', async () => {
    const documents = new Map<string, Document>();
    documents.set(
      'zeta',
      documentWithEffects('zeta', [
        effect('s-late', 300, [{ insert: 'secret text' }, { delete: 4 }]),
        effect('s-early', 100, [{ retain: 2 }, { insert: { image: 'x' } }, { delete: 1 }]),
      ]),
    );
    documents.set(
      'alpha',
      documentWithEffects('alpha', [
        effect('s-a', 200, [{ insert: 'ab' }]),
        effect('s-capped', 250, [{ insert: 'ab' }], {
          insertedChars: 4096,
          deletedChars: 1,
          truncated: true,
        }),
      ]),
    );
    documents.set('no-effects', documentWithEffects('no-effects', undefined));
    documents.set('empty-effects', documentWithEffects('empty-effects', []));

    const res = await call(
      buildApi({ hocuspocus: { documents } }),
      '/v1/local/metrics/agent-effects',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      effects: [
        {
          'doc.name': 'alpha',
          entries: [
            {
              sessionId: 's-a',
              agentType: 'claude',
              editedAt: '1970-01-01T00:00:00.200Z',
              insertedChars: 2,
              deletedChars: 0,
            },
            {
              sessionId: 's-capped',
              agentType: 'claude',
              editedAt: '1970-01-01T00:00:00.250Z',
              insertedChars: 4096,
              deletedChars: 1,
            },
          ],
        },
        {
          'doc.name': 'zeta',
          entries: [
            {
              sessionId: 's-early',
              agentType: 'claude',
              editedAt: '1970-01-01T00:00:00.100Z',
              insertedChars: 1,
              deletedChars: 1,
            },
            {
              sessionId: 's-late',
              agentType: 'claude',
              editedAt: '1970-01-01T00:00:00.300Z',
              insertedChars: 11,
              deletedChars: 4,
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(res.body)).not.toContain('secret text');
  });

  test('agent-effects leaves out an edit whose time is not a published date and keeps every other edit', async () => {
    const documents = new Map<string, Document>();
    documents.set(
      'alpha',
      documentWithEffects('alpha', [
        effect('s-far', 1e20, [{ insert: 'x' }]),
        effect('s-missing', null as unknown as number, [{ insert: 'x' }]),
        effect('s-year-10000', Date.UTC(10_000, 0, 1), [{ insert: 'x' }]),
        effect('s-kept', 200, [{ insert: 'ab' }]),
      ]),
    );
    documents.set('beta', documentWithEffects('beta', [effect('s-beta', 100, [{ insert: 'c' }])]));
    const { log, warns, errors } = capturingLog();

    const res = await call(
      buildApi({ hocuspocus: { documents }, log }),
      '/v1/local/metrics/agent-effects',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      effects: [
        {
          'doc.name': 'alpha',
          entries: [
            {
              sessionId: 's-kept',
              agentType: 'claude',
              editedAt: '1970-01-01T00:00:00.200Z',
              insertedChars: 2,
              deletedChars: 0,
            },
          ],
        },
        {
          'doc.name': 'beta',
          entries: [
            {
              sessionId: 's-beta',
              agentType: 'claude',
              editedAt: '1970-01-01T00:00:00.100Z',
              insertedChars: 1,
              deletedChars: 0,
            },
          ],
        },
      ],
    });
    expect(warns).toEqual(['[metrics-agent-effects] skipped agent edits whose time is not a date']);
    expect(errors).toEqual([]);
  });

  test('agent-effects excludes the system document', async () => {
    const documents = new Map<string, Document>();
    for (const name of [SYSTEM_DOC_NAME, 'visible']) {
      documents.set(name, documentWithEffects(name, [effect(`s-${name}`, 1, [{ insert: 'x' }])]));
    }

    const res = await call(
      buildApi({ hocuspocus: { documents } }),
      '/v1/local/metrics/agent-effects',
    );

    expect(res.status).toBe(200);
    expect(
      (res.body as { effects: { 'doc.name': string }[] }).effects.map((b) => b['doc.name']),
    ).toEqual(['visible']);
  });

  test('agent-effects logs the failing document and answers a masked 500', async () => {
    const documents = new Map<string, Document>();
    documents.set('broken', documentWithEffects('broken', [effect('s-broken', 1, 42)]));
    const { log, errors } = capturingLog();

    const res = await call(
      buildApi({ hocuspocus: { documents }, log }),
      '/v1/local/metrics/agent-effects',
    );

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      defined: false,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: {
        instance: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
        type: 'urn:openknowledge:error:internal',
      },
    });
    expect(errors).toEqual([
      {
        fields: expect.objectContaining({ 'doc.name': 'broken' }),
        message: '[metrics-agent-effects] handler failed',
      },
    ]);
  });

  test('watcher-decisions maps each decision record in ring order', async () => {
    watcherRing.records = [
      { ts: 10, decision: 'dispatched', kind: 'change', path: 'docs/a.md', pathRole: 'content' },
      {
        ts: 20,
        decision: 'drop-filter-excluded',
        kind: 'create',
        path: '.ok/local/x',
        pathRole: 'ok-local',
      },
    ];

    const res = await call(buildApi(), '/v1/local/metrics/watcher-decisions');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      decisions: [
        {
          decidedAt: '1970-01-01T00:00:00.010Z',
          decision: 'dispatched',
          event: 'change',
          'doc.name': 'docs/a.md',
          pathRole: 'content',
        },
        {
          decidedAt: '1970-01-01T00:00:00.020Z',
          decision: 'drop-filter-excluded',
          event: 'create',
          'doc.name': '.ok/local/x',
          pathRole: 'ok-local',
        },
      ],
    });
  });
});

describe('POST /v1/local/client-logs/submit', () => {
  function rendererSpies() {
    const renderer = loggerFactory.getLogger('renderer');
    return {
      info: vi.spyOn(renderer, 'info'),
      warn: vi.spyOn(renderer, 'warn'),
      error: vi.spyOn(renderer, 'error'),
    };
  }

  test('logs each entry at its level with the renderer fields and reports the accepted count', async () => {
    const spies = rendererSpies();

    const res = await postClientLogs(buildApi(), {
      entries: [
        {
          level: 'info',
          message: 'info message',
          fields: { component: 'tree', source: 'spoofed' },
          sourceId: 'app.js',
          lineNumber: 12,
          loggedAt: '2026-12-04T00:00:01.234Z',
        },
        { level: 'warn', message: 'warn message', event: 'warn-event' },
        { level: 'error', message: 'error message' },
      ],
    });

    expect(res).toMatchObject({ status: 200, body: { accepted: 3 } });
    expect(spies.info).toHaveBeenCalledWith(
      {
        component: 'tree',
        eventSource: 'spoofed',
        source: 'renderer-console',
        transport: 'web',
        sourceId: 'app.js',
        lineNumber: 12,
        clientTs: 1_796_342_401_234,
      },
      'info message',
    );
    expect(spies.warn).toHaveBeenCalledWith(
      { source: 'renderer-console', transport: 'web' },
      'warn-event',
    );
    expect(spies.error).toHaveBeenCalledWith(
      { source: 'renderer-console', transport: 'web' },
      'error message',
    );
  });

  test("keeps a structured event's own source as eventSource beside the renderer-console tag", async () => {
    const spies = rendererSpies();

    await postClientLogs(buildApi(), {
      entries: [
        {
          level: 'warn',
          message: 'update required',
          event: 'ok-app-update-required',
          fields: { event: 'ok-app-update-required', source: 'client-outdated' },
        },
      ],
    });

    expect(spies.warn).toHaveBeenCalledWith(
      {
        event: 'ok-app-update-required',
        eventSource: 'client-outdated',
        source: 'renderer-console',
        transport: 'web',
      },
      'ok-app-update-required',
    );
  });

  test('a dropped-entry gap is logged as client-log-entries-dropped', async () => {
    const spies = rendererSpies();

    const res = await postClientLogs(buildApi(), {
      entries: [{ level: 'info', message: 'after the gap' }],
      droppedSinceLastFlush: 5,
    });

    expect(res).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(spies.warn).toHaveBeenCalledWith(
      {
        source: 'renderer-console',
        transport: 'web',
        event: 'client-log-entries-dropped',
        droppedSinceLastFlush: 5,
      },
      'client-log-entries-dropped',
    );
  });

  test('no gap marker is logged when nothing was dropped', async () => {
    const spies = rendererSpies();

    await postClientLogs(buildApi(), {
      entries: [{ level: 'info', message: 'no gap' }],
      droppedSinceLastFlush: 0,
    });

    expect(spies.warn).not.toHaveBeenCalled();
  });

  test('stamps the sending connection type on forwarded entries', async () => {
    const spies = rendererSpies();
    const api = buildApi();
    const send = async (incoming: IncomingMessage, message: string) =>
      postClientLogs(api, { entries: [{ level: 'info', message }] }, { incoming });
    const cursor = peer(LOOPBACK);
    stampIngressContext(cursor, { connectionType: 'desktop' });
    const older = peer(LOOPBACK);
    stampIngressContext(older, { connectionType: 'unknown' });
    const noKind = peer(LOOPBACK);
    stampIngressContext(noKind, {});

    expect((await send(cursor, 'from-cursor')).status).toBe(200);
    expect((await send(older, 'from-older-client')).status).toBe(200);
    expect((await send(noKind, 'from-no-kind')).status).toBe(200);
    expect((await send(peer(LOOPBACK), 'from-unstamped')).status).toBe(200);

    const fieldsOf = (message: string) => {
      const found = spies.info.mock.calls.find((c) => c[1] === message);
      if (found === undefined) throw new Error(`no renderer log line for ${message}`);
      return found[0];
    };
    expect(fieldsOf('from-cursor')).toMatchObject({ connectionType: 'desktop' });
    expect(fieldsOf('from-older-client')).toMatchObject({ connectionType: 'unknown' });
    expect(fieldsOf('from-no-kind')).not.toHaveProperty('connectionType');
    expect(fieldsOf('from-unstamped')).not.toHaveProperty('connectionType');
  });

  test('an entry the logger fails on does not drop the rest of the batch', async () => {
    const spies = rendererSpies();
    spies.info.mockImplementationOnce(() => {
      throw new Error('sink failed');
    });

    const res = await postClientLogs(buildApi(), {
      entries: [
        { level: 'info', message: 'first' },
        { level: 'info', message: 'second' },
      ],
    });

    expect(res).toMatchObject({ status: 200, body: { accepted: 2 } });
    expect(spies.info).toHaveBeenLastCalledWith(
      { source: 'renderer-console', transport: 'web' },
      'second',
    );
  });

  test('a body failing the input schema answers 400 without logging', async () => {
    const spies = rendererSpies();

    const res = await postClientLogs(buildApi(), { entries: [{ level: 'loud', message: 'x' }] });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(spies.info).not.toHaveBeenCalled();
  });

  test('a malformed JSON body answers 400', async () => {
    const res = await call(buildApi(), CLIENT_LOGS_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"entries":',
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('a non-JSON content type answers 415', async () => {
    const res = await call(buildApi(), CLIENT_LOGS_PATH, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ entries: [] }),
    });

    expect(res.status).toBe(415);
    expect(res.body).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
  });

  test('runs inside the mutation gate', async () => {
    const gate = passthroughGate();
    const run = vi.spyOn(gate, 'run');
    const api = buildApi({ semantics: { mutations: gate } });

    expect((await call(api, '/v1/local/metrics/reconciliation')).status).toBe(200);
    expect(run).not.toHaveBeenCalled();
    expect((await postClientLogs(api, { entries: [] })).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('answers 503 without retry guidance once the server is shutting down', async () => {
    const spies = rendererSpies();
    const mutations = passthroughGate();
    await mutations.close();
    const api = buildApi({ semantics: { mutations } });

    const res = await postClientLogs(api, { entries: [{ level: 'info', message: 'late' }] });

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(res.body).toEqual({
      defined: true,
      code: 'SERVICE_UNAVAILABLE',
      message: 'The server is shutting down.',
      data: { type: 'urn:openknowledge:error:api-unavailable' },
    });
    expect(spies.info).not.toHaveBeenCalled();
    expect((await call(api, '/v1/local/metrics/reconciliation')).status).toBe(200);
  });

  test('is still served to a single-file preview', async () => {
    const res = await postClientLogs(buildApi({ semantics: { singleFile: true } }), {
      entries: [{ level: 'info', message: 'preview' }],
    });

    expect(res).toMatchObject({ status: 200, body: { accepted: 1 } });
  });
});
