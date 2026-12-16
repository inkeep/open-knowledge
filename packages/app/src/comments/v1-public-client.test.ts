import {
  createPublicApiClient,
  type PublicApiClient,
  type PublicApiClientOptions,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import { setCommentsAvailable } from './provider';

const mocked = vi.hoisted(() => ({
  connect: vi.fn(),
  projectId: vi.fn(),
}));

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectBrainPublicApi: mocked.connect,
}));
vi.mock('@/lib/brain-capabilities', () => ({ publicApiBrainId: mocked.projectId }));

import {
  applyCommentOperation,
  createCommentThread,
  listCommentThreads,
  readCommentThread,
  readCommentThreadMessages,
  replyToCommentThread,
} from './v1-client.ts';

function answering(
  reply: (init: RequestInit) => Promise<Response>,
  timeoutMs?: number,
  options: Pick<PublicApiClientOptions, 'validation'> = { validation: 'full' },
) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    ...options,
    origin: 'https://project.example',
    fetch: (_url, init) => reply(init),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function apiError(status: number, code: string): Response {
  return Response.json({ code, message: 'Refused' }, { status });
}

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://project.example' } });
  mocked.projectId.mockReturnValue('project-1');
  resetBrainApiReportsForTests();
});

function unavailableLogs(warn: { mock: { calls: unknown[][] } }): unknown[] {
  return warn.mock.calls
    .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
    .filter(
      (entry): entry is { event: string } =>
        entry !== null && entry.event === 'brain-api-unavailable',
    );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

test('the cloud editor pages through the oRPC client rather than legacy HTTP', async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [{ id: 'one' }], nextCursor: 'next' })
    .mockResolvedValueOnce({ items: [{ id: 'two' }], nextCursor: null });
  mocked.connect.mockResolvedValue({
    brains: { comments: { list } },
  } as unknown as PublicApiClient);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);

  const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

  expect(result).toEqual({ ok: true, value: [{ id: 'one' }, { id: 'two' }] });
  expect(list).toHaveBeenNthCalledWith(
    1,
    { brainId: 'project-1', documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' },
    {},
  );
  expect(list).toHaveBeenNthCalledWith(
    2,
    {
      brainId: 'project-1',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      cursor: 'next',
    },
    {},
  );
  expect(fetcher).not.toHaveBeenCalled();
});

test('the cloud editor sends a stable create key and maps scope refusal', async () => {
  const refusal = await answering(async () => apiError(403, 'FORBIDDEN'))
    .brains.comments.list({ brainId: 'project-1', documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })
    .catch((error: unknown) => error);
  const create = vi.fn().mockRejectedValue(refusal);
  mocked.connect.mockResolvedValue({
    brains: { comments: { create } },
  } as unknown as PublicApiClient);
  const result = await createCommentThread({
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'document' },
    visibility: 'shared',
    body: 'A note',
  });
  expect(result).toMatchObject({ ok: false, reason: 'forbidden', status: 403, source: 'api' });
  expect(create).toHaveBeenCalledWith({
    brainId: 'project-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'document' },
    visibility: 'shared',
    body: 'A note',
    idempotencyKey: expect.any(String),
  });
});

test('a comment-started chat reads its thread’s passage through the Brain API', async () => {
  const requests: string[] = [];
  mocked.connect.mockResolvedValue(
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://project.example',
      fetch: async (url, init) => {
        requests.push(`${init.method} ${new URL(url).pathname} ${String(init.body ?? '')}`.trim());
        return Response.json({
          brainId: 'project-1',
          id: 'thread-1',
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          target: { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
          visibility: 'shared',
          createdBy: { userId: 'principal-1', name: '', image: null, email: '' },
          actor: null,
          status: 'open',
          createdAt: new Date(1).toISOString(),
          updatedAt: null,
          path: null,
          messages: [],
          passage: { kind: 'current', text: 'ten dollars' },
        });
      },
    }),
  );

  expect(await readCommentThread('thread-1')).toMatchObject({
    ok: true,
    value: { id: 'thread-1', passage: { kind: 'current', text: 'ten dollars' } },
  });
  expect(requests).toEqual(['GET /v1/brains/project-1/comments/thread-1']);
});

test('without the Project API, a thread read is unavailable rather than sent elsewhere', async () => {
  mocked.projectId.mockReturnValue(null);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  expect(await readCommentThread('thread-1')).toMatchObject({
    ok: false,
    reason: 'unavailable',
  });
  expect(mocked.connect).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

function redirected(response: Response): Response {
  Object.defineProperty(response, 'redirected', { value: true });
  return response;
}

test.each([
  ['a scope refusal', async () => apiError(403, 'FORBIDDEN'), 'forbidden', 403, 'api'],
  ['a missing thread', async () => apiError(404, 'NOT_FOUND'), 'not-found', 404, 'api'],
  ['a stale revision', async () => apiError(409, 'CONFLICT'), 'state-invalid', 409, 'api'],
  [
    'an unavailable authority',
    async () => apiError(503, 'SERVICE_UNAVAILABLE'),
    'unavailable',
    503,
    'api',
  ],
  [
    'an oversized request',
    async () => apiError(413, 'PAYLOAD_TOO_LARGE'),
    'invalid-request',
    413,
    'api',
  ],
  ['a request timeout', async () => apiError(408, 'TIMEOUT'), 'unreachable', 408, 'api'],
  ['a rate limit', async () => apiError(429, 'TOO_MANY_REQUESTS'), 'unavailable', 429, 'api'],
  ['a failed upstream', async () => apiError(502, 'BAD_GATEWAY'), 'unavailable', 502, 'api'],
  ['a server deadline', async () => apiError(504, 'GATEWAY_TIMEOUT'), 'unreachable', 504, 'api'],
  [
    'a server fault',
    async () => apiError(500, 'INTERNAL_SERVER_ERROR'),
    'request-failed',
    500,
    'api',
  ],
  [
    'a gateway outage page',
    async () => new Response('<html>down</html>', { status: 503 }),
    'gateway',
    503,
    'gateway',
  ],
  [
    'a gateway sign-in page',
    async () => new Response('<html>sign in</html>', { status: 401 }),
    'gateway',
    401,
    'gateway',
  ],
  [
    'a gateway refusal page',
    async () => new Response('<html>blocked</html>', { status: 403 }),
    'gateway',
    403,
    'gateway',
  ],
  [
    'an unmounted API path',
    async () => new Response('<html>nope</html>', { status: 404 }),
    'gateway',
    404,
    'gateway',
  ],
  [
    'a sign-in page the network redirected the request to',
    async () =>
      redirected(
        new Response('<html>Sign in to the network</html>', {
          headers: { 'content-type': 'text/html' },
        }),
      ),
    'gateway',
    200,
    'gateway',
  ],
  [
    'a body that breaks the contract',
    async () => Response.json({ counts: 'many' }),
    'unreadable',
    null,
    'response',
  ],
  [
    'an unreadable JSON body',
    async () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    'unreadable',
    null,
    'response',
  ],
  [
    'a network failure',
    async () => {
      throw new TypeError('Failed to fetch');
    },
    'unreachable',
    null,
    'transport',
  ],
])('the cloud editor reads %s', async (_name, reply, reason, status, source) => {
  mocked.connect.mockResolvedValue(answering(reply));
  const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
  expect(result).toEqual({ ok: false, reason, status, source });
});

test('a window without an API credential reads as unavailable, not as a 401, and logs the missing client once', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.connect.mockResolvedValue(undefined);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const unavailable = { ok: false, reason: 'unavailable', status: null, source: 'client' };

  expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual(
    unavailable,
  );
  expect(
    await applyCommentOperation({
      kind: 'reply',
      operationId: '00000000-0000-4000-8000-000000000001',
      clientCreatedAt: 1,
      threadId: 'thread-1',
      payload: { body: 'queued' },
    }),
  ).toEqual(unavailable);
  expect(fetcher).not.toHaveBeenCalled();
  expect(unavailableLogs(warn)).toEqual([{ event: 'brain-api-unavailable', reason: 'no-client' }]);
});

test('a window with no brain to address reads as unavailable without connecting and logs the missing id once', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.projectId.mockReturnValue(null);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const unavailable = { ok: false, reason: 'unavailable', status: null, source: 'client' };

  expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual(
    unavailable,
  );
  expect(mocked.connect).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(unavailableLogs(warn)).toEqual([
    { event: 'brain-api-unavailable', reason: 'no-project-id' },
  ]);
});

const WITHOUT_ANSWER = '[comments] public API call failed without an answer from the API';
const queuedReply = {
  kind: 'reply' as const,
  operationId: '00000000-0000-4000-8000-000000000001',
  clientCreatedAt: 1,
  threadId: 'thread',
  payload: { body: 'queued reply' },
};

test('a queued write that fails with an error nothing labelled may have applied, and the cause is recorded', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.connect.mockResolvedValue({
    brains: {
      comments: { messages: { create: vi.fn().mockRejectedValue(new RangeError('a bug')) } },
    },
  } as unknown as PublicApiClient);

  const result = await applyCommentOperation(queuedReply);

  expect(result).toMatchObject({ ok: false, reason: 'unconfirmed', source: 'unknown' });
  expect(warn).toHaveBeenCalledExactlyOnceWith(WITHOUT_ANSWER, {
    procedure: 'brains.comments.messages.create',
    source: 'unknown',
    name: 'RangeError',
  });
});

test('a queued write whose client could not be set up was never sent, and the cause is recorded', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.connect.mockRejectedValue(
    new TypeError(
      'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/public-api.js',
    ),
  );

  const result = await applyCommentOperation(queuedReply);

  expect(result).toMatchObject({ ok: false, reason: 'request-failed', source: 'client' });
  expect(warn).toHaveBeenCalledExactlyOnceWith(WITHOUT_ANSWER, {
    procedure: 'brains.comments.messages.create',
    source: 'client',
    name: 'TypeError',
  });
});

test('a gateway 503 with Retry-After keeps the wait under both comment providers', async () => {
  const gatewayPage = () =>
    new Response('<html>Down for maintenance</html>', {
      status: 503,
      headers: { 'content-type': 'text/html', 'Retry-After': '30' },
    });
  mocked.connect.mockImplementation(
    async ({ observe }: { observe?: (response: Response) => void }) =>
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'https://project.example',
        fetch: async () => {
          const response = gatewayPage();
          observe?.(response);
          return response;
        },
      }),
  );
  onTestFinished(() => setCommentsAvailable(false));
  setCommentsAvailable(true);
  const sqliteResult = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
  setCommentsAvailable(false);
  const legacyFetch = vi.fn(async () => gatewayPage());
  vi.stubGlobal('fetch', legacyFetch);

  const jsonResult = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

  expect(sqliteResult).toMatchObject({ ok: false, source: 'gateway', retryAfterMs: 30_000 });
  expect(jsonResult).toMatchObject({ ok: false, source: 'gateway', retryAfterMs: 30_000 });
  expect(legacyFetch).not.toHaveBeenCalled();
});

test('the cloud editor reads a request past its deadline as unreachable', async () => {
  mocked.connect.mockResolvedValue(
    answering(
      (init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      5,
    ),
  );
  const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });
  expect(result).toEqual({
    ok: false,
    reason: 'unreachable',
    status: null,
    source: 'transport',
  });
});

const thread = {
  brainId: 'project-1',
  threadId: 't1',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
  target: { kind: 'text', quote: 'PAYLOAD-SENTINEL', prefix: null, suffix: null },
  visibility: 'shared',
  createdBy: { userId: 'u1', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [],
};

test('the cloud editor reads an anchor kind this build cannot render as an unfamiliar target', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const item = { ...thread, target: { kind: 'image', src: 'PAYLOAD-SENTINEL' } };
  mocked.connect.mockImplementation(async (options?: Pick<PublicApiClientOptions, 'validation'>) =>
    answering(async () => Response.json({ items: [item], nextCursor: null }), undefined, options),
  );

  const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

  expect(mocked.connect).toHaveBeenCalledWith(expect.objectContaining({ validation: 'full' }));
  expect(result).toMatchObject({
    ok: true,
    value: [{ id: 't1', target: { kind: 'unknown', raw: { kind: 'image' } } }],
  });
  expect(warn).not.toHaveBeenCalled();
});

test('the cloud editor reads a thread status and audience this build does not know', async () => {
  const item = {
    ...thread,
    status: 'archived',
    visibility: 'workspace',
    messages: [
      {
        brainId: 'project-1',
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        messageId: 'm1',
        threadId: 't1',
        createdBy: { userId: 'u1', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Hello',
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
  mocked.connect.mockImplementation(async (options?: Pick<PublicApiClientOptions, 'validation'>) =>
    answering(async () => Response.json({ items: [item], nextCursor: null }), undefined, options),
  );

  const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

  expect(mocked.connect).toHaveBeenCalledWith(expect.objectContaining({ validation: 'full' }));
  expect(result).toMatchObject({
    ok: true,
    value: [
      {
        status: 'archived',
        visibility: 'workspace',
        messages: [{ body: 'Hello' }],
      },
    ],
  });
});

test.each([
  [
    'a gateway sign-in page',
    async () => new Response('<html>sign in</html>', { status: 401 }),
    401,
    'gateway',
  ],
  [
    'a gateway refusal page',
    async () => new Response('<html>blocked</html>', { status: 403 }),
    403,
    'gateway',
  ],
  [
    'a gateway outage page',
    async () => new Response('<html>down</html>', { status: 503 }),
    503,
    'gateway',
  ],
  [
    'the Worker timing out with GATEWAY_TIMEOUT',
    async () => apiError(504, 'GATEWAY_TIMEOUT'),
    504,
    'api',
  ],
  [
    'an answer that breaks the contract',
    async () => Response.json({ thread: { ...thread, target: { kind: 'property', path: [] } } }),
    null,
    'response',
  ],
  [
    'a network failure',
    async () => {
      throw new TypeError('Failed to fetch');
    },
    null,
    'transport',
  ],
])('a reply answered by %s may have been posted', async (_name, reply, status, source) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.connect.mockResolvedValue(answering(reply));

  const result = await replyToCommentThread('t1', { body: 'Agreed' });

  expect(result).toEqual({ ok: false, reason: 'unconfirmed', status, source });
});

test('an answer that breaks the contract is reported as one this build cannot read', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const unreadable = vi.fn();
  onTestFinished(subscribeUnreadablePublicApiAnswers(unreadable));
  mocked.connect.mockResolvedValue(
    answering(async () =>
      Response.json({ thread: { ...thread, target: { kind: 'property', path: [] } } }),
    ),
  );

  const result = await replyToCommentThread('t1', { body: 'Agreed' });

  expect(result).toMatchObject({ ok: false, source: 'response' });
  expect(unreadable).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    '[comments] public API response this build cannot read',
    expect.objectContaining({ procedure: expect.any(String) }),
  );
});

const operation = {
  kind: 'create' as const,
  operationId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  clientCreatedAt: 1,
  payload: {
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text' as const },
    visibility: 'shared' as const,
    body: 'Hi',
  },
};

test('a queued operation reads only the thread id, so a newer thread shape still lands', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const unreadable = vi.fn();
  onTestFinished(subscribeUnreadablePublicApiAnswers(unreadable));
  mocked.connect.mockImplementation(async (options?: Pick<PublicApiClientOptions, 'validation'>) =>
    answering(
      async () =>
        Response.json({
          ...thread,
          id: operation.operationId,
          target: { kind: 'image', src: 'a.png' },
        }),
      undefined,
      options,
    ),
  );

  const result = await applyCommentOperation(operation);

  expect(mocked.connect).toHaveBeenCalledWith(
    expect.objectContaining({ validation: 'except-outputs' }),
  );
  expect(result).toMatchObject({
    ok: true,
    value: { thread: { id: operation.operationId }, created: null },
  });
  expect(unreadable).toHaveBeenCalledOnce();
});

test.each([
  ['without a thread id', { status: 'open' }],
  ['as an empty object', {}],
])('a queued operation answered %s is unconfirmed', async (_name, body) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.connect.mockImplementation(async (options?: Pick<PublicApiClientOptions, 'validation'>) =>
    answering(async () => Response.json(body), undefined, options),
  );

  const result = await applyCommentOperation(operation);

  expect(result).toEqual({
    ok: false,
    reason: 'unconfirmed',
    status: null,
    source: 'response',
  });
});

test.each([
  ['an empty success', () => new Response(null, { status: 200 })],
  ['a success with no content', () => new Response(null, { status: 204 })],
])(
  'a thread read answered with %s takes its reason from the pair the answer carries, so it reads as a gateway failure',
  async (_name, reply) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocked.connect.mockImplementation(
      async (options?: Pick<PublicApiClientOptions, 'validation'>) =>
        answering(async () => reply(), undefined, options),
    );

    const result = await readCommentThreadMessages('t1');

    expect(result).toEqual({
      ok: false,
      reason: 'gateway',
      status: null,
      source: 'gateway',
    });
  },
);
