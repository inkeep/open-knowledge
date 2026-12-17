import { mkdtemp, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localEndpointContract } from '@inkeep/openknowledge-core/local-api';
import { listPublicApiProcedures, type PublicApiMeta } from '@inkeep/openknowledge-core/public-api';
import {
  GUARD_REFUSALS,
  type GuardRefusal,
  type LocalGuardCause,
} from '@inkeep/openknowledge-core/public-api/guard-refusals';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { brainShuttingDownResponse, brainStillOpeningResponse } from '@inkeep/openknowledge-server';
import { implement } from '@orpc/server';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { brainOwnership } from '../../server/src/public-api/brain-ownership.ts';
import { concretePath } from '../../server/src/public-api/concrete-path.test-helper.ts';
import { createPublicApiPolicyHandler } from '../../server/src/public-api/handler.ts';
import { localV1Routes } from '../../server/src/public-api/local-v1-routes.ts';
import { type RawResponse, rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { startNodeBrain } from './boot.ts';
import {
  bootFolderHostRig,
  type FolderHostRig,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import {
  type ServedAnswer,
  servedAnswerOf,
  undeclaredParts,
} from './local-declared-answer.test-helper.ts';
import { localTokenResolver } from './token-resolver.ts';

interface FolderSyncCall {
  readonly operationId: string;
  readonly method: string;
  readonly template: string;
  readonly path: string;
  readonly effect: PublicApiMeta['effect'];
}

type RetryAfter = string | null;

interface Answered {
  readonly call: FolderSyncCall;
  readonly shape: string;
  readonly answer: ServedAnswer;
  readonly retryAfter: RetryAfter;
}

type LocalGuardRecipe =
  | {
      readonly provoke: 'socket';
      collect(rig: FolderHostRig, calls: readonly FolderSyncCall[]): Promise<Answered[]>;
    }
  | {
      readonly provoke: 'unit';
      readonly reason: string;
      collect(calls: readonly FolderSyncCall[]): Promise<Answered[]>;
    };

type Send = (port: number, call: FolderSyncCall) => Promise<RawResponse>;

interface SocketShape {
  readonly send: Send;
  readonly retryAfter: RetryAfter;
}

type HeldEffect = 'read' | 'write';

function callsFor(
  contract: typeof localV1Routes.folderSync.contract | typeof localEndpointContract,
): FolderSyncCall[] {
  return listPublicApiProcedures(contract).map(({ route, meta }) => ({
    operationId: route.operationId,
    method: route.method,
    template: route.path,
    path: concretePath(route.path),
    effect: meta.effect,
  }));
}

const CALLS = callsFor(localV1Routes.folderSync.contract);

const OTHER_BRAIN = '550e8400-e29b-41d4-a716-446655440000';
const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

function send(
  port: number,
  call: FolderSyncCall,
  headers: Readonly<Record<string, string>> = {},
  body: string | undefined = call.method === 'GET' ? undefined : '{}',
  path = call.path,
): Promise<RawResponse> {
  return rawRequest(port, path, {
    method: call.method,
    headers: {
      ...(body === undefined
        ? {}
        : {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
          }),
      ...headers,
    },
    body,
  });
}

function socketShapes(shapes: Readonly<Record<string, SocketShape>>) {
  return async (rig: FolderHostRig, calls: readonly FolderSyncCall[]) => {
    const answered: Answered[] = [];
    for (const [shape, { send: sendShape, retryAfter }] of Object.entries(shapes))
      for (const call of calls)
        answered.push({ call, shape, answer: await sendShape(rig.port, call), retryAfter });
    return answered;
  };
}

function fromPeerOnAnotherMachine(rig: FolderHostRig): Send {
  return async (port, call) => {
    const remote = (socket: Socket) =>
      Object.defineProperty(socket, 'remoteAddress', { value: '203.0.113.7' });
    rig.host.httpServer.prependListener('connection', remote);
    try {
      return await send(port, call);
    } finally {
      rig.host.httpServer.off('connection', remote);
    }
  };
}

type FailingRead = 'throws' | 'never settles';

function failingFolderSyncHandler(read: FailingRead) {
  const os = implement(localV1Routes.folderSync.contract).$context<{ request: Request }>();
  const authorization = os.middleware(({ next }) => next());
  const owned = os
    .use(authorization)
    .use(brainOwnership({ projectId: BRAIN_ID, acceptLocalAlias: true }));
  return createPublicApiPolicyHandler(
    os.router({
      brains: {
        folderSync: {
          capabilities: {
            get: owned.brains.folderSync.capabilities.get.handler(() =>
              read === 'throws'
                ? Promise.reject(new Error('the folder sync capabilities read failed'))
                : new Promise<never>(() => undefined),
            ),
          },
        },
      },
    }),
    {
      authorization,
      onFailure: () => undefined,
      ...(read === 'never settles' ? { timeoutMs: () => 1 } : {}),
    },
  );
}

function handlerShapes(read: FailingRead) {
  return async (calls: readonly FolderSyncCall[]) => {
    const handler = failingFolderSyncHandler(read);
    const answered: Answered[] = [];
    for (const call of calls) {
      const request = new Request(`http://127.0.0.1${call.path}`, { method: call.method });
      const response = await handler.handle(request, { request });
      if (response === undefined) throw new Error(`${call.operationId} matched no procedure`);
      answered.push({
        call,
        shape: `a folder sync procedure that ${read}`,
        answer: await servedAnswerOf(response),
        retryAfter: null,
      });
    }
    return answered;
  };
}

function heldShapes(
  answer: typeof brainStillOpeningResponse,
  when: string,
  retryAfter: Readonly<Record<HeldEffect, RetryAfter>>,
) {
  return (calls: readonly FolderSyncCall[]): Promise<Answered[]> =>
    Promise.all(
      calls.map(async (call) => {
        const held: HeldEffect = call.effect === 'read' ? 'read' : 'write';
        const request = new Request(`http://127.0.0.1${call.path}`, {
          method: call.method,
          ...(call.method === 'GET'
            ? {}
            : {
                headers: {
                  'content-type': 'application/json',
                  'openknowledge-connection-type': 'cli',
                },
                body: '{}',
              }),
        });
        return {
          call,
          shape: `a ${held} held ${when}`,
          answer: await servedAnswerOf(await answer(request, held)),
          retryAfter: retryAfter[held],
        };
      }),
    );
}

async function stoppedHostShapes(calls: readonly FolderSyncCall[]): Promise<Answered[]> {
  const sandbox = await makeFolderHostSandbox();
  try {
    const host = await sandbox.start();
    const { httpServer } = host;
    const closeListener = httpServer.close.bind(httpServer);
    let probes: Promise<RawResponse[]> | undefined;
    httpServer.close = ((callback?: (error?: Error) => void) => {
      probes = Promise.all(calls.map((call) => send(host.port, call)));
      const close = () => {
        closeListener(callback);
      };
      void probes.then(close, close);
      return httpServer;
    }) as typeof httpServer.close;
    await host.close();
    const answers = await probes;
    if (answers === undefined) throw new Error('The host closed without closing its listener');
    return calls.map((call, index) => ({
      call,
      shape: 'a request that arrives once the server stops taking requests',
      answer: answers[index] as RawResponse,
      retryAfter: null,
    }));
  } finally {
    await sandbox.close();
  }
}

const LOCAL_GUARD_RECIPES = {
  'desktop-endpoint-not-found': {
    provoke: 'socket',
    collect: socketShapes({
      'a desktop-only path on the brain server': { send, retryAfter: null },
    }),
  },
  'brain-mismatch': {
    provoke: 'socket',
    collect: socketShapes({
      'another brain in the header': {
        send: (port, call) => send(port, call, { 'openknowledge-brain-id': OTHER_BRAIN }),
        retryAfter: null,
      },
      'another brain in the query': {
        send: (port, call) =>
          send(port, call, {}, undefined, `${call.path}?openknowledge-brain-id=${OTHER_BRAIN}`),
        retryAfter: null,
      },
    }),
  },
  'loopback-required': {
    provoke: 'socket',
    collect: (rig, calls) =>
      socketShapes({
        'a peer on another machine': { send: fromPeerOnAnotherMachine(rig), retryAfter: null },
      })(rig, calls),
  },
  'host-not-allowed': {
    provoke: 'socket',
    collect: socketShapes({
      'a rebound Host': {
        send: (port, call) => send(port, call, { host: `attacker.example:${port}` }),
        retryAfter: null,
      },
      'a forwarding header': {
        send: (port, call) => send(port, call, { 'x-forwarded-for': '203.0.113.7' }),
        retryAfter: null,
      },
    }),
  },
  'origin-not-allowed': {
    provoke: 'socket',
    collect: socketShapes({
      'a cross-site Origin': {
        send: (port, call) => send(port, call, { origin: 'http://evil.example' }),
        retryAfter: null,
      },
    }),
  },
  'body-not-json': {
    provoke: 'socket',
    collect: socketShapes({
      'a body not sent as JSON': {
        send: (port, call) => send(port, call, { 'content-type': 'text/plain' }, 'not json'),
        retryAfter: null,
      },
    }),
  },
  'if-match': {
    provoke: 'socket',
    collect: socketShapes({
      'a tag on a read without a validator': {
        send: (port, call) => send(port, call, { 'if-match': '"old"' }),
        retryAfter: null,
      },
    }),
  },
  'agent-header': {
    provoke: 'socket',
    collect: socketShapes({
      'an unlisted connection type': {
        send: (port, call) => send(port, call, { 'openknowledge-connection-type': 'unlisted' }),
        retryAfter: null,
      },
    }),
  },
  'server-stopping': {
    provoke: 'socket',
    collect: async (_rig, calls) => [
      ...(await stoppedHostShapes(calls)),
      ...(await heldShapes(
        brainShuttingDownResponse,
        'while Import again copies the files when the server closes',
        { read: '2', write: null },
      )(calls)),
    ],
  },
  'brain-opening': {
    provoke: 'unit',
    reason:
      'a folder host gives this answer only to a request it held too long while Import again copies the files of a brain whose check failed, so this runs the answer that gap gives each held folder sync request',
    collect: heldShapes(brainStillOpeningResponse, 'too long while Import again copies the files', {
      read: '2',
      write: '2',
    }),
  },
  internal: {
    provoke: 'unit',
    reason:
      'nothing a request sends makes the folder sync capabilities check on the folder host fail unexpectedly, so this drives the shared /v1 handler with a capabilities read that throws',
    collect: handlerShapes('throws'),
  },
  'read-deadline': {
    provoke: 'unit',
    reason:
      'the folder sync capabilities check on the folder host settles well inside the 15-second read deadline, so this drives the shared /v1 handler with a capabilities read that never settles under a 1 ms deadline',
    collect: handlerShapes('never settles'),
  },
} as const satisfies Record<Exclude<LocalGuardCause, 'payload-too-large'>, LocalGuardRecipe>;

let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig({ 'a.md': '# A\n' });
  await rig.host.opening;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

function servedCode({ headers, body }: ServedAnswer): unknown {
  if (String(headers['content-type']).split(';', 1)[0] !== 'application/json') return undefined;
  return (JSON.parse(body) as { code?: unknown }).code;
}

test.each(
  Object.entries(LOCAL_GUARD_RECIPES) as [keyof typeof LOCAL_GUARD_RECIPES, LocalGuardRecipe][],
)(
  'the %s refusal answers each tested operation as the local API reference lists it',
  async (cause, recipe) => {
    const refusal: GuardRefusal = GUARD_REFUSALS[cause];
    const calls = cause === 'desktop-endpoint-not-found' ? callsFor(localEndpointContract) : CALLS;
    const answered =
      recipe.provoke === 'socket' ? await recipe.collect(rig, calls) : await recipe.collect(calls);
    expect(answered.length).toBeGreaterThan(0);
    if (recipe.provoke === 'socket') expect(answered.length).toBeGreaterThanOrEqual(calls.length);
    expect(
      answered.map(({ call, shape, answer }) => ({
        operation: `${call.operationId} with ${shape}`,
        code: servedCode(answer),
        retryAfter: answer.headers['retry-after'] ?? null,
        undeclared: undeclaredParts(call.operationId, answer, refusal),
      })),
    ).toEqual(
      answered.map(({ call, shape, retryAfter }) => ({
        operation: `${call.operationId} with ${shape}`,
        code: refusal.code,
        retryAfter,
        undeclared: [],
      })),
    );
  },
  60_000,
);

test('a brain that is closing answers a folder sync request with the shutdown refusal the local API reference lists, and other paths as before', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-folder-sync-closing-'));
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'brain.sqlite'),
    brainId: BRAIN_ID,
    principalResolver: localTokenResolver('local-secret', 'local-user'),
  });
  const closing = brain.close();
  try {
    const fetched = (path: string, method = 'GET') =>
      brain.fetch(
        new Request(`http://127.0.0.1${path}`, {
          method,
          ...(method === 'GET'
            ? {}
            : {
                headers: {
                  'content-type': 'application/json',
                  'openknowledge-connection-type': 'cli',
                },
                body: '{}',
              }),
        }),
      );
    const answered = await Promise.all(
      CALLS.map(async (call) => ({
        call,
        answer: await servedAnswerOf(await fetched(call.path, call.method)),
      })),
    );
    expect(
      answered.map(({ call, answer }) => ({
        operationId: call.operationId,
        code: servedCode(answer),
        retryAfter: answer.headers['retry-after'],
        undeclared: undeclaredParts(call.operationId, answer, GUARD_REFUSALS['server-stopping']),
      })),
    ).toEqual(
      CALLS.map((call) => ({
        operationId: call.operationId,
        code: GUARD_REFUSALS['server-stopping'].code,
        retryAfter: undefined,
        undeclared: [],
      })),
    );
    const local = await servedAnswerOf(await fetched('/v1/local/metrics/reconciliation'));
    expect({ status: local.status, body: JSON.parse(local.body) }).toEqual({
      status: 503,
      body: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'The server is shutting down.',
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      },
    });
    const outside = await fetched('/api/create-page');
    expect({ status: outside.status, body: await outside.text() }).toEqual({
      status: 503,
      body: 'Brain is shutting down',
    });
  } finally {
    await closing;
    await rm(directory, { recursive: true, force: true });
  }
});
