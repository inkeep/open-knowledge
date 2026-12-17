import { AsyncLocalStorage } from 'node:async_hooks';
import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { implement } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import { NestedBrainScopeError } from '../brain-content-scope.ts';
import { BRAIN_OPEN_FAILED_TYPE, BrainOpenRefusal } from '../brain-open-refusal.ts';
import { SYMLINK_ESCAPE_REFUSAL } from '../content-scope-refusal.ts';
import { SymlinkEscapeError, SymlinkLoopError } from '../fs-safety.ts';
import {
  createMutationGate,
  type MutationGate,
  type WriteAdmission,
  type WriteAdmissionCall,
} from '../mutation-gate.ts';
import { ContentScopeAdmissionError } from '../server-content-policy.ts';
import {
  type BrainRequestContext,
  brainAuthorization,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import { brainOwnership } from './brain-ownership.ts';
import { createPublicApiPolicyHandler } from './handler.ts';
import {
  type LocalCallSemanticsOptions,
  localCallSemantics,
  type RequestPrincipalScope,
  SINGLE_FILE_PREVIEW_REFUSAL,
  STORE_BACKED_REFUSAL,
} from './local-call-semantics.ts';
import { localV1Routes } from './local-v1-routes.ts';

const READ_PATH = '/v1/local/metrics/reconciliation';
const ACTION_PATH = '/v1/local/client-logs/submit';
const READ_OPERATION = 'local_metrics_reconciliation_get';
const ACTION_OPERATION = 'local_clientLogs_submit';

interface Observed {
  gateRuns: number;
  insideGate: boolean;
  readSawGate: boolean | undefined;
  actionSawGate: boolean | undefined;
  readPrincipal: string | undefined;
  actionPrincipal: string | undefined;
}

function observingGate(observed: Observed): MutationGate {
  const passthrough = createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() });
  return {
    async run(operation, options) {
      observed.gateRuns += 1;
      return passthrough.run(async () => {
        observed.insideGate = true;
        try {
          return await operation();
        } finally {
          observed.insideGate = false;
        }
      }, options);
    },
    close: () => passthrough.close(),
  };
}

const principals = new AsyncLocalStorage<string>();

function serve(overrides: Partial<LocalCallSemanticsOptions> = {}, readFault?: Error) {
  const observed: Observed = {
    gateRuns: 0,
    insideGate: false,
    readSawGate: undefined,
    actionSawGate: undefined,
    readPrincipal: undefined,
    actionPrincipal: undefined,
  };
  const api = implement(localApiContract)
    .$context<{ request: Request }>()
    .use(
      localCallSemantics({
        mutations: observingGate(observed),
        principalScope: undefined,
        previewWrites: new Set(),
        storeBackedOperations: new Set([READ_OPERATION, ACTION_OPERATION]),
        ...overrides,
      }),
    );
  const handler = createPublicApiPolicyHandler({
    metrics: {
      reconciliation: {
        get: api.metrics.reconciliation.get.handler(() => {
          if (readFault !== undefined) throw readFault;
          observed.readSawGate = observed.insideGate;
          observed.readPrincipal = principals.getStore();
          return {};
        }),
      },
    },
    clientLogs: {
      submit: api.clientLogs.submit.handler(({ input }) => {
        observed.actionSawGate = observed.insideGate;
        observed.actionPrincipal = principals.getStore();
        return { accepted: input.entries.length };
      }),
    },
  });
  async function call(path: string, headers: Record<string, string> = {}) {
    const request = new Request(`http://127.0.0.1${path}`, {
      method: path === ACTION_PATH ? 'POST' : 'GET',
      headers: path === ACTION_PATH ? { 'content-type': 'application/json', ...headers } : headers,
      ...(path === ACTION_PATH
        ? { body: JSON.stringify({ entries: [{ level: 'info', message: 'probe' }] }) }
        : {}),
    });
    const response = await handler.handle(request, { request });
    if (response === undefined) throw new Error(`${path} matched no procedure`);
    return {
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: (await response.json()) as unknown,
    };
  }
  return { call, observed };
}

describe('localCallSemantics', () => {
  test('an action runs inside the mutation gate and a read does not', async () => {
    const { call, observed } = serve();

    const read = await call(READ_PATH);
    expect(read.status).toBe(200);
    expect(observed.gateRuns).toBe(0);
    expect(observed.readSawGate).toBe(false);

    const action = await call(ACTION_PATH);
    expect(action).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(observed.gateRuns).toBe(1);
    expect(observed.actionSawGate).toBe(true);
  });

  test('an action after the gate closes answers 503 without retry guidance while a read still runs', async () => {
    const mutations = createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() });
    await mutations.close();
    const { call, observed } = serve({ mutations });

    expect(await call(ACTION_PATH)).toEqual({
      status: 503,
      retryAfter: null,
      body: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'The server is shutting down.',
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      },
    });
    expect(observed.actionSawGate).toBeUndefined();
    expect((await call(READ_PATH)).status).toBe(200);
  });

  test.each([
    ['still opening', BrainOpenRefusal.opening(), '2', 'urn:openknowledge:error:brain-busy'],
    ['refused for good', BrainOpenRefusal.failed(), null, BRAIN_OPEN_FAILED_TYPE],
  ])(
    'an action a brain open refuses as %s answers 503 with its type, and a retry hint only while it opens',
    async (_name, refusal, retryAfter, type) => {
      const seen: WriteAdmissionCall[] = [];
      const admission: WriteAdmission = {
        admitsNow: () => false,
        async admit(_write, call) {
          seen.push(call);
          throw refusal;
        },
      };
      const mutations = createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() }, admission);
      const { call, observed } = serve({ mutations });

      expect(await call(ACTION_PATH)).toMatchObject({
        status: 503,
        retryAfter,
        body: { code: 'SERVICE_UNAVAILABLE', message: refusal.message, data: { type } },
      });
      expect(seen).toEqual([{ operationId: ACTION_OPERATION, signal: expect.any(AbortSignal) }]);
      expect(observed.actionSawGate).toBeUndefined();
      expect((await call(READ_PATH)).status).toBe(200);
    },
  );

  test.each([
    ['a nested project', new NestedBrainScopeError('/content/nested')],
    ['a path outside the content scope', new ContentScopeAdmissionError()],
  ])('a procedure that reaches %s answers 403 with the refusal', async (_name, fault) => {
    const { call } = serve({}, fault);

    expect(await call(READ_PATH)).toEqual({
      status: 403,
      retryAfter: null,
      body: {
        code: 'FORBIDDEN',
        message: fault.message,
        data: { type: 'urn:openknowledge:error:forbidden' },
      },
    });
  });

  test('a procedure that hits a symlink escape answers 400 without naming the path', async () => {
    const { call } = serve({}, new SymlinkEscapeError('/content/link -> /etc/passwd'));

    expect(await call(READ_PATH)).toEqual({
      status: 400,
      retryAfter: null,
      body: {
        code: 'BAD_REQUEST',
        message: SYMLINK_ESCAPE_REFUSAL,
        data: { type: 'urn:openknowledge:error:invalid-request' },
      },
    });
  });

  test.each([
    [
      'a symlink escape as PATH_ESCAPE',
      new SymlinkEscapeError('/content/link -> /etc/passwd'),
      { code: 'PATH_ESCAPE', message: SYMLINK_ESCAPE_REFUSAL },
    ],
    [
      'a symlink loop as BAD_REQUEST naming the loop',
      new SymlinkLoopError(),
      {
        code: 'BAD_REQUEST',
        message: SYMLINK_ESCAPE_REFUSAL,
        data: { type: 'urn:openknowledge:error:symlink-loop' },
      },
    ],
  ])(
    'a procedure declaring PATH_ESCAPE answers %s without naming the path',
    async (_name, fault, body) => {
      const authorized = brainAuthorization({
        authorize: async () => ({
          outcome: 'resolved' as const,
          context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'person' } },
          principal: { id: 'person', source: 'test' },
        }),
      });
      const os = implement(localV1Routes.fileActions.contract).$context<BrainRequestContext>();
      const api = os
        .use(authorized)
        .use(brainOwnership({ projectId: 'local' }, { resource: 'brain' }))
        .use(
          localCallSemantics({
            mutations: observingGate({
              gateRuns: 0,
              insideGate: false,
              readSawGate: undefined,
              actionSawGate: undefined,
              readPrincipal: undefined,
              actionPrincipal: undefined,
            }),
            principalScope: undefined,
            previewWrites: new Set(),
            storeBackedOperations: new Set(['brains_folders_create']),
          }),
        );
      const handler = createBrainPublicApiHandler(
        os.router({
          brains: {
            folders: {
              create: api.brains.folders.create.handler(() => {
                throw fault;
              }),
            },
          },
        }),
        authorized,
      );
      const request = new Request('http://127.0.0.1/v1/brains/local/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ path: 'notes' }),
      });
      const response = await handler.handle(request, { request });
      if (response === undefined) throw new Error('the folder create matched no procedure');

      expect({
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
        body: await response.json(),
      }).toEqual({ status: 400, retryAfter: null, body });
    },
  );

  test('a single-file preview refuses an action outside the preview writes with 403', async () => {
    const { call, observed } = serve({ singleFile: true });

    expect(await call(ACTION_PATH)).toEqual({
      status: 403,
      retryAfter: null,
      body: {
        code: 'FORBIDDEN',
        message: SINGLE_FILE_PREVIEW_REFUSAL,
        data: { type: 'urn:openknowledge:error:forbidden' },
      },
    });
    expect(SINGLE_FILE_PREVIEW_REFUSAL).toBe('Single-file previews cannot manage brain files.');
    expect(observed.actionSawGate).toBeUndefined();
    expect(observed.gateRuns).toBe(0);
    expect((await call(READ_PATH)).status).toBe(200);
  });

  test('a single-file preview runs an action listed in the preview writes inside the gate', async () => {
    const { call, observed } = serve({
      singleFile: true,
      previewWrites: new Set([ACTION_OPERATION]),
    });

    expect(await call(ACTION_PATH)).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(observed.actionSawGate).toBe(true);
  });

  test('the store-backed runtime refuses a procedure outside its operations with 503 and no retry guidance', async () => {
    const { call, observed } = serve({ storeBackedOperations: new Set() });

    for (const path of [READ_PATH, ACTION_PATH]) {
      expect(await call(path), path).toEqual({
        status: 503,
        retryAfter: null,
        body: {
          code: 'SERVICE_UNAVAILABLE',
          message: STORE_BACKED_REFUSAL,
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
      });
    }
    expect(STORE_BACKED_REFUSAL).toBe('This feature is disabled in the store-backed runtime.');
    expect(observed.readSawGate).toBeUndefined();
    expect(observed.actionSawGate).toBeUndefined();
  });

  test('the store-backed runtime runs a procedure listed in its operations', async () => {
    const { call, observed } = serve({
      storeBackedOperations: new Set([READ_OPERATION, ACTION_OPERATION]),
    });

    expect((await call(READ_PATH)).status).toBe(200);
    expect(await call(ACTION_PATH)).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(observed.actionSawGate).toBe(true);
  });

  test('the store-backed runtime takes precedence over the single-file preview allowance', async () => {
    const { call } = serve({
      storeBackedOperations: new Set(),
      singleFile: true,
      previewWrites: new Set([ACTION_OPERATION]),
    });

    expect(await call(ACTION_PATH)).toMatchObject({
      status: 503,
      body: { code: 'SERVICE_UNAVAILABLE', message: STORE_BACKED_REFUSAL },
    });
  });

  test('the principal scope receives the request headers and the handler runs inside it', async () => {
    const scopedHeaders: Readonly<Record<string, string | string[] | undefined>>[] = [];
    const principalScope: RequestPrincipalScope = (headers, run) => {
      scopedHeaders.push(headers);
      const principal = headers['x-probe-principal'];
      return principals.run(typeof principal === 'string' ? principal : 'none', run);
    };
    const { call, observed } = serve({ principalScope });

    expect((await call(READ_PATH, { 'x-probe-principal': 'reader' })).status).toBe(200);
    expect((await call(ACTION_PATH, { 'x-probe-principal': 'writer' })).status).toBe(200);

    expect(scopedHeaders).toEqual([
      expect.objectContaining({ 'x-probe-principal': 'reader' }),
      expect.objectContaining({
        'x-probe-principal': 'writer',
        'content-type': 'application/json',
      }),
    ]);
    expect(observed.readPrincipal).toBe('reader');
    expect(observed.actionPrincipal).toBe('writer');
    expect(observed.actionSawGate).toBe(true);
  });

  test('without a principal scope the handler runs outside any principal', async () => {
    const { call, observed } = serve();

    expect((await call(READ_PATH, { 'x-probe-principal': 'reader' })).status).toBe(200);
    expect(observed.readPrincipal).toBeUndefined();
  });
});
