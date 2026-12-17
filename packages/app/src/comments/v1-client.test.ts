import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainScopeFromPath,
  enterBrain,
  initializeBrainScope,
  switchBrainScope,
} from '@/lib/brain-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { setCommentsAvailable } from './provider';
import {
  applyCommentOperation,
  type CommentsResult,
  createCommentThread,
  deleteCommentMessage,
  deleteCommentThread,
  editCommentMessage,
  listCommentThreads,
  readCommentThread,
  readCommentThreadMessages,
  replyToCommentThread,
  updateCommentThread,
} from './v1-client';

const origin = 'http://localhost:4000';
const brainId = '12345678-1234-4234-8234-123456789012';
const base = `${origin}/v1/brains/${brainId}/comments`;

const thread = {
  brainId,
  id: 'thread-1',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
  target: { kind: 'text', quote: null, prefix: null, suffix: null },
  visibility: 'shared',
  createdBy: { id: 'principal-1', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1200).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [
    {
      brainId,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: 'message-1',
      threadId: 'thread-1',
      createdBy: { id: 'principal-1', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'still accurate?',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    },
    {
      brainId,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: 'message-2',
      threadId: 'thread-1',
      createdBy: { id: 'principal-2', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'checking now',
      createdAt: new Date(1200).toISOString(),
      updatedAt: null,
    },
  ],
};

const reply = thread.messages[1];

const operation = {
  kind: 'create',
  operationId: '00000000-0000-4000-8000-000000000001',
  clientCreatedAt: 1,
  payload: {
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    target: { kind: 'text' },
    visibility: 'shared',
    body: 'why?',
  },
} as const;

interface StubCall {
  url: string;
  init: RequestInit;
}

function withoutId<T extends { readonly id: string }>(record: T): Omit<T, 'id'> {
  const { id: _id, ...rest } = record;
  return rest;
}

function stubFetch(...replies: (() => Response | Promise<Response>)[]): StubCall[] {
  const calls: StubCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      const reply = replies[Math.min(calls.length, replies.length) - 1];
      if (!reply) throw new Error('no reply');
      return reply();
    }),
  );
  return calls;
}

function answer(body: unknown, status = 200, headers?: HeadersInit): () => Response {
  return () => Response.json(body, { status, headers });
}

function refuse(status: number, code: string, headers?: HeadersInit): () => Response {
  return answer({ code, message: 'Refused' }, status, headers);
}

function sentBody(call: StubCall | undefined): unknown {
  return JSON.parse(String(call?.init.body));
}

function browserTab(pathname = '/'): void {
  vi.stubGlobal('window', { location: { origin, pathname, protocol: 'http:' } });
  initializeBrainScope(brainScopeFromPath(pathname));
}

beforeEach(() => {
  browserTab();
  setBrowserBrainId(brainId);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  setCommentsAvailable(false);
});

const CLOUD_SERVER =
  parseCloudServer('https://ok.example.com') ?? expect.unreachable('the server parses');

function desktopCloudBrainWindow(brainId: string, fetch?: LocalEndpointFetch) {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      ...(fetch === undefined ? {} : { fetch }),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  vi.stubGlobal('window', {
    location: { origin: 'file://', pathname: '/index.html', protocol: 'file:' },
    okDesktop: {},
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'wsp_atlas',
      brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Atlas',
  });
  return endpoint;
}

describe('reading threads', () => {
  test('a document listing asks the comments resource for that document and follows every page', async () => {
    const second = { ...thread, id: 'thread-0', messages: [] };
    const calls = stubFetch(
      answer({ items: [thread], nextCursor: 'page-2' }),
      answer({ items: [second], nextCursor: null }),
    );

    const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(calls.map((call) => call.init.method)).toEqual(['GET', 'GET']);
    expect(new URL(calls[0].url).pathname).toBe(new URL(base).pathname);
    expect(new URL(calls[0].url).searchParams.get('documentId')).toBe(
      'doc_01m7p56r9wf3jtg6dpvx1et023',
    );
    expect(new URL(calls[1].url).searchParams.get('cursor')).toBe('page-2');
    expect(result).toEqual({ ok: true, value: [thread, second] });
  });

  test('a listing reports the threads read so far before it asks for each next page', async () => {
    const second = { ...thread, id: 'thread-0', messages: [] };
    const third = { ...thread, id: 'thread-00', messages: [] };
    const held = Promise.withResolvers<Response>();
    const calls = stubFetch(
      answer({ items: [thread], nextCursor: 'page-2' }),
      () => held.promise,
      answer({ items: [third], nextCursor: null }),
    );
    const pages: string[][] = [];

    const listing = listCommentThreads(
      {},
      { onPage: (threads) => pages.push(threads.map((read) => read.id)) },
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(pages).toEqual([[thread.id]]);

    held.resolve(Response.json({ items: [second], nextCursor: 'page-3' }));
    expect(await listing).toEqual({ ok: true, value: [thread, second, third] });
    expect(pages).toEqual([[thread.id], [thread.id, second.id]]);
  });

  test('a listing aborted while a page is in flight asks for no further page', async () => {
    const stop = new AbortController();
    const calls = stubFetch(
      () => {
        stop.abort();
        return Response.json({ items: [thread], nextCursor: 'page-2' });
      },
      answer({ items: [], nextCursor: null }),
    );

    const result = await listCommentThreads(
      { documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' },
      { signal: stop.signal },
    );

    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
  });

  test('a status narrowing rides the same resource as a query', async () => {
    const calls = stubFetch(answer({ items: [], nextCursor: null }));

    await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023', status: 'resolved' });

    const query = new URL(calls[0].url).searchParams;
    expect(query.get('documentId')).toBe('doc_01m7p56r9wf3jtg6dpvx1et023');
    expect(query.get('status')).toBe('resolved');
  });

  test('an authorized empty document reads as an empty success, not a failure', async () => {
    stubFetch(answer({ items: [], nextCursor: null }));

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: true,
      value: [],
    });
  });

  test('a cloud tab addresses the comments of the brain it is served under', async () => {
    browserTab(`/projects/${brainId}/notes`);
    const calls = stubFetch(answer({ items: [], nextCursor: null }));

    await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(new URL(calls[0].url).pathname).toBe(
      `/projects/${brainId}/v1/brains/${brainId}/comments`,
    );
  });

  test('a desktop window showing a Cloud brain addresses that brain rather than the browser identity', async () => {
    const cloudBrainId = '87654321-4321-4321-8321-210987654321';
    const endpoint = desktopCloudBrainWindow(cloudBrainId);
    endpoint.answerCloud('brains.comments.list', () => ({ items: [], nextCursor: null }));

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: true,
      value: [],
    });
    expect(
      endpoint.requests.map(({ url, headers }) => ({
        path: url.pathname,
        query: url.search,
        account: headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      })),
    ).toEqual([
      {
        path: `/v1/brains/${cloudBrainId}/comments`,
        query: '?documentId=doc_01m7p56r9wf3jtg6dpvx1et023',
        account: 'account-a',
      },
    ]);
  });

  test('messages arrive in the order the server sent them', async () => {
    stubFetch(answer({ items: [thread], nextCursor: null }));

    const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value[0].messages.map((message) => message.id)).toEqual([
      'message-1',
      'message-2',
    ]);
  });

  test('a thread whose messages are out of server order is unreadable', async () => {
    stubFetch(
      answer({
        items: [{ ...thread, messages: [thread.messages[1], thread.messages[0]] }],
        nextCursor: null,
      }),
    );

    const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(result).toEqual({
      ok: false,
      reason: 'unreadable',
      status: null,
      source: 'response',
    });
  });
});

describe('one typed path', () => {
  test('a brain without the comments service never falls back to the legacy comments routes', async () => {
    setCommentsAvailable(false);
    const calls = stubFetch(refuse(404, 'NOT_FOUND'));

    const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      `/v1/brains/${brainId}/comments`,
    ]);
    expect(result).toEqual({
      ok: false,
      reason: 'not-found',
      status: 404,
      source: 'api',
    });
  });

  test('a local server without a published brain id is addressed as the local brain', async () => {
    setBrowserBrainId(null);
    const calls = stubFetch(answer({ items: [], nextCursor: null }));

    await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

    expect(new URL(calls[0].url).pathname).toBe('/v1/brains/local/comments');
  });

  test('a cloud tab whose brain id has not loaded is unavailable without a request', async () => {
    browserTab(`/projects/${brainId}/notes`);
    setBrowserBrainId(null);
    const calls = stubFetch(answer({ items: [], nextCursor: null }));
    const unavailable = {
      ok: false,
      reason: 'unavailable',
      status: null,
      source: 'client',
    };

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual(
      unavailable,
    );
    expect(await applyCommentOperation(operation)).toEqual(unavailable);
    expect(calls).toEqual([]);
  });
});

describe('typed failures', () => {
  test('an unavailable authority is distinguishable from an empty result', async () => {
    stubFetch(refuse(503, 'SERVICE_UNAVAILABLE'));

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: false,
      reason: 'unavailable',
      status: 503,
      source: 'api',
    });
  });

  test.each([
    [401, 'UNAUTHORIZED', 'unauthenticated'],
    [403, 'FORBIDDEN', 'forbidden'],
    [404, 'NOT_FOUND', 'not-found'],
    [405, 'METHOD_NOT_SUPPORTED', 'invalid-request'],
    [408, 'TIMEOUT', 'unreachable'],
    [409, 'CONFLICT', 'state-invalid'],
    [412, 'PRECONDITION_FAILED', 'invalid-request'],
    [429, 'TOO_MANY_REQUESTS', 'unavailable'],
    [500, 'INTERNAL_SERVER_ERROR', 'request-failed'],
    [502, 'BAD_GATEWAY', 'unavailable'],
    [503, 'SERVICE_UNAVAILABLE', 'unavailable'],
    [504, 'GATEWAY_TIMEOUT', 'unreachable'],
  ])('status %i (%s) from the server reads as %s', async (status, code, reason) => {
    stubFetch(refuse(status, code));

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: false,
      reason,
      status,
      source: 'api',
    });
  });

  test('a brain out of storage refuses a reply as full, not as a transient outage', async () => {
    stubFetch(answer({ code: 'INSUFFICIENT_STORAGE', message: 'Project storage is full.' }, 507));

    expect(await replyToCommentThread('thread-1', { body: 'checking now' })).toEqual({
      ok: false,
      reason: 'project-storage-full',
      status: 507,
      source: 'api',
    });
  });

  test.each([
    ['changing a message', () => editCommentMessage('thread-1', 'message-1', { body: 'edited' })],
    ['deleting a message', () => deleteCommentMessage('thread-1', 'message-1')],
    ['deleting a thread', () => deleteCommentThread('thread-1')],
  ])(
    '%s someone else wrote reads as the author rule, not a lack of access',
    async (_label, write) => {
      const refusal = {
        code: 'FORBIDDEN',
        message: 'Only the author can change or delete this comment',
        data: {
          type: 'urn:openknowledge:error:comments-forbidden',
          reason: 'not_author',
          retryable: false,
          reasons: ['not_author'],
        },
      };
      stubFetch(answer(refusal, 403), answer(refusal, 403));

      expect(await write()).toEqual({
        ok: false,
        reason: 'not-author',
        status: 403,
        source: 'api',
      });
    },
  );

  test.each([401, 403, 404, 409, 503])(
    'a %i without an API error body is a gateway answer, not an API verdict',
    async (status) => {
      stubFetch(answer(null, status));

      expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
        ok: false,
        reason: 'gateway',
        status,
        source: 'gateway',
      });
    },
  );

  test('a write a gateway answered may have been applied', async () => {
    stubFetch(answer(null, 403));

    expect(await replyToCommentThread('thread-1', { body: 'reply' })).toEqual({
      ok: false,
      reason: 'unconfirmed',
      status: 403,
      source: 'gateway',
    });
  });

  test.each(['1e3', '0x10', '-5', '1.5', '', 'soon'])(
    'ignores a Retry-After of %j, which RFC 9110 does not allow',
    async (header) => {
      stubFetch(refuse(429, 'TOO_MANY_REQUESTS', { 'Retry-After': header }));

      const result = await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' });

      expect(result).toMatchObject({ reason: 'unavailable', status: 429 });
      expect(result).not.toHaveProperty('retryAfterMs');
    },
  );

  test('reads a Retry-After date as the time left until it, and a past date as no wait', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('Wed, 01 Oct 2026 10:00:00 GMT') });
    try {
      stubFetch(
        refuse(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': 'Wed, 01 Oct 2026 10:00:09 GMT' }),
      );
      expect(
        await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }),
      ).toMatchObject({
        retryAfterMs: 9000,
      });

      stubFetch(
        refuse(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': 'Wed, 01 Oct 2026 09:59:00 GMT' }),
      );
      expect(
        await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }),
      ).toMatchObject({ retryAfterMs: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a success answer that is not JSON is a gateway answer, not a broken contract', async () => {
    stubFetch(() => new Response('<html>Sign in to the network</html>', { status: 200 }));

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: false,
      reason: 'gateway',
      status: 200,
      source: 'gateway',
    });
  });

  test('an unreachable server is not mistaken for a server verdict', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      }),
    );

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: false,
      reason: 'unreachable',
      status: null,
      source: 'transport',
    });
  });

  test('an answer cut off while it is read is unreachable', async () => {
    stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    expect(await listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' })).toEqual({
      ok: false,
      reason: 'unreachable',
      status: null,
      source: 'transport',
    });
  });
});

describe('a write from a Desktop Cloud brain window that the client deadline cuts off', () => {
  beforeEach(() => {
    setBrowserBrainId(null);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    [
      'the local endpoint takes the request and never answers, so the timed-out write may have been applied',
      'serving',
      { ok: false, reason: 'unconfirmed', status: null, source: 'transport' },
      1,
    ],
    [
      'the local endpoint is not serving yet, so the write was never sent',
      'not serving yet',
      { ok: false, reason: 'request-failed', status: null, source: 'client' },
      0,
    ],
  ] as const)('%s', async (_name, endpointState, expected, sends) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn<LocalEndpointFetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const endpoint = desktopCloudBrainWindow(brainId, fetchMock);
    if (endpointState === 'not serving yet') endpoint.holdNoneYet();

    const result = replyToCommentThread('thread-1', { body: 'reply' });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await result).toEqual(expected);
    expect(fetchMock).toHaveBeenCalledTimes(sends);
  });
});

describe('thread and message operations', () => {
  test('creating a thread posts the document, visibility, first message and a fresh idempotency key', async () => {
    const calls = stubFetch(answer(thread, 201));
    const { docId, ...rest } = {
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      target: { kind: 'property', key: 'status', path: [] },
      visibility: 'private',
      body: 'still accurate?',
    } as const;

    const result = await createCommentThread({ docId, ...rest });
    await createCommentThread({ docId, ...rest });

    expect(calls[0].url).toBe(base);
    expect(calls[0].init.method).toBe('POST');
    expect(sentBody(calls[0])).toEqual({
      documentId: docId,
      ...rest,
      idempotencyKey: expect.any(String),
    });
    expect(sentBody(calls[1])).not.toEqual(sentBody(calls[0]));
    expect(result).toEqual({ ok: true, value: thread });
  });

  test.each([
    [
      'create',
      operation,
      base,
      'POST',
      { ...operation.payload, idempotencyKey: operation.operationId },
      { kind: 'create', created: thread },
    ],
    [
      'reply',
      {
        kind: 'reply',
        operationId: operation.operationId,
        clientCreatedAt: 1,
        threadId: 'thread/1',
        payload: { body: 'queued reply' },
      },
      `${base}/thread%2F1/messages`,
      'POST',
      { body: 'queued reply', idempotencyKey: operation.operationId },
      { kind: 'reply' },
    ],
    [
      'edit',
      {
        kind: 'edit',
        operationId: operation.operationId,
        clientCreatedAt: 1,
        threadId: 'thread/1',
        messageId: 'message 2',
        payload: { body: 'queued edit' },
      },
      `${base}/thread%2F1/messages/message%202`,
      'PATCH',
      { body: 'queued edit' },
      { kind: 'edit' },
    ],
  ] as const)(
    'a queued %s uses its resource without queue metadata and preserves its retry identity',
    async (kind, queued, url, method, body, applied) => {
      const calls = stubFetch(answer(kind === 'create' ? thread : reply));

      const result = await applyCommentOperation(queued);
      await applyCommentOperation(queued);

      expect(calls.map((call) => ({ url: call.url, method: call.init.method }))).toEqual([
        { url, method },
        { url, method },
      ]);
      expect(calls.map(sentBody)).toEqual([body, body]);
      expect(result).toEqual({
        ok: true,
        value: { state: 'applied', thread: { id: 'thread-1' }, ...applied },
      });
    },
  );

  test('a queued create acknowledges a thread from a server that predates `id` and keeps every ID', async () => {
    const { id: threadId, ...threadRest } = thread;
    const older = {
      ...threadRest,
      threadId,
      messages: thread.messages.map(({ id: messageId, ...message }) => ({ ...message, messageId })),
    };
    stubFetch(answer(older));

    const result = await applyCommentOperation(operation);

    expect(result).toEqual({
      ok: true,
      value: {
        state: 'applied',
        thread: { id: 'thread-1' },
        kind: 'create',
        created: thread,
      },
    });
  });

  test('a queued create reads the posted thread from a reply that carries a capacity warning', async () => {
    stubFetch(
      answer({
        ...thread,
        warnings: [{ code: 'capacity_near_full', detail: 'The brain is almost full.' }],
      }),
    );

    const result = await applyCommentOperation(operation);

    expect(result).toEqual({
      ok: true,
      value: { state: 'applied', thread: { id: 'thread-1' }, kind: 'create', created: thread },
    });
  });

  test.each([
    ['the listed thread', thread],
    [
      'the thread a server from before `id` names by threadId',
      {
        ...withoutId(thread),
        threadId: thread.id,
        messages: thread.messages.map((message) => ({
          ...withoutId(message),
          messageId: message.id,
        })),
      },
    ],
  ])('reading a thread reads %s', async (_answer, body) => {
    const calls = stubFetch(answer(body), answer(body));

    const read = await readCommentThread('thread-1');
    const messages = await readCommentThreadMessages('thread-1');

    expect(calls.map((call) => call.url)).toEqual([`${base}/thread-1`, `${base}/thread-1`]);
    expect(read).toEqual({ ok: true, value: thread });
    expect(messages).toEqual({
      ok: true,
      value: {
        id: 'thread-1',
        messages: thread.messages.map(({ id, body: text }) => ({ id, body: text })),
      },
    });
  });

  test('resolving a thread patches its status on the thread resource', async () => {
    const calls = stubFetch(answer({ ...thread, status: 'resolved' }));

    const result = await updateCommentThread('thread-1', { status: 'resolved' });

    expect(result).toEqual({ ok: true, value: { ...thread, status: 'resolved' } });
    expect(calls[0].url).toBe(`${base}/thread-1`);
    expect(calls[0].init.method).toBe('PATCH');
    expect(sentBody(calls[0])).toEqual({ status: 'resolved' });
  });

  test('deleting a thread answers with the id of the deleted thread it returns', async () => {
    const calls = stubFetch(answer(thread));

    const result = await deleteCommentThread('thread-1');

    expect(calls[0].url).toBe(`${base}/thread-1`);
    expect(calls[0].init.method).toBe('DELETE');
    expect(result).toEqual({ ok: true, value: 'thread-1' });
  });

  test('a reply posts to the thread message collection with an idempotency key and answers the message', async () => {
    const calls = stubFetch(answer(reply, 201));

    expect(await replyToCommentThread('thread-1', { body: 'checking now' })).toEqual({
      ok: true,
      value: reply,
    });

    expect(calls[0].url).toBe(`${base}/thread-1/messages`);
    expect(calls[0].init.method).toBe('POST');
    expect(sentBody(calls[0])).toEqual({
      body: 'checking now',
      idempotencyKey: expect.any(String),
    });
  });

  test('editing a message addresses that message resource and answers the message', async () => {
    const edited = { ...reply, body: 'checked', updatedAt: new Date(1300).toISOString() };
    const calls = stubFetch(answer(edited));

    expect(await editCommentMessage('thread-1', 'message-2', { body: 'checked' })).toEqual({
      ok: true,
      value: edited,
    });

    expect(calls[0].url).toBe(`${base}/thread-1/messages/message-2`);
    expect(calls[0].init.method).toBe('PATCH');
  });

  test('identifiers needing escaping stay inside one path segment', async () => {
    const calls = stubFetch(answer(reply));

    await editCommentMessage('thread/1', 'message 2', { body: 'checked' });

    expect(calls[0].url).toBe(`${base}/thread%2F1/messages/message%202`);
  });
});

describe('each call takes its HTTP method and its effect from one descriptor', () => {
  const operation = {
    kind: 'edit' as const,
    operationId: '3f2c8a4e-1b6d-4f7a-9c2e-5d8b7a6f4e3c',
    clientCreatedAt: 1,
    threadId: 'thread-1',
    messageId: 'message-1',
    payload: { body: 'edited' },
  };
  test.each<[string, () => Promise<CommentsResult<unknown>>, string, string, 'read' | 'write']>([
    [
      'list',
      () => listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }),
      'GET',
      `${base}?documentId=doc_01m7p56r9wf3jtg6dpvx1et023`,
      'read',
    ],
    [
      'create',
      () =>
        createCommentThread({
          docId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          target: { kind: 'document' },
          visibility: 'shared',
          body: 'new',
        }),
      'POST',
      base,
      'write',
    ],
    [
      'apply operation',
      () => applyCommentOperation(operation),
      'PATCH',
      `${base}/thread-1/messages/message-1`,
      'write',
    ],
    ['get', () => readCommentThread('thread-1'), 'GET', `${base}/thread-1`, 'read'],
    [
      'get messages',
      () => readCommentThreadMessages('thread-1'),
      'GET',
      `${base}/thread-1`,
      'read',
    ],
    [
      'update',
      () => updateCommentThread('thread-1', { status: 'resolved' }),
      'PATCH',
      `${base}/thread-1`,
      'write',
    ],
    ['delete', () => deleteCommentThread('thread-1'), 'DELETE', `${base}/thread-1`, 'write'],
    [
      'reply',
      () => replyToCommentThread('thread-1', { body: 'reply' }),
      'POST',
      `${base}/thread-1/messages`,
      'write',
    ],
    [
      'edit message',
      () => editCommentMessage('thread-1', 'message-1', { body: 'edited' }),
      'PATCH',
      `${base}/thread-1/messages/message-1`,
      'write',
    ],
    [
      'delete message',
      () => deleteCommentMessage('thread-1', 'message-1'),
      'DELETE',
      `${base}/thread-1/messages/message-1`,
      'write',
    ],
  ])('%s', async (_name, call, method, url, effect) => {
    const calls = stubFetch(answer(null, 403));

    const result = await call();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(url);
    expect(calls[0]?.init.method).toBe(method);
    expect(result).toMatchObject({
      ok: false,
      status: 403,
      source: 'gateway',
      reason: effect === 'write' ? 'unconfirmed' : 'gateway',
    });
  });
});
