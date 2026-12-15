import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { classifyFailure, isAuthFailure } from './failure-classes.ts';
import {
  daemonPublicApi,
  isMissingDocument,
  preflightCloudBrain,
  publicApiFailure,
  readServerText,
} from './public-api.ts';
import { DaemonAuthenticationError, type DaemonTransport } from './transport.ts';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const BRAIN_URL = `https://cloud.example.com/projects/${BRAIN_ID}`;

interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly raw?: { readonly contentType: string; readonly text: string };
}

const NOTES_A = { id: 'doc-notes-a', path: 'notes/a.md', title: 'A' };
const NOTES_A_METADATA = {
  kind: 'document',
  ...NOTES_A,
  brainId: BRAIN_ID,
  documentType: 'markdown',
  size: 4,
  version: '1.1',
  executable: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

let server: Server;
let serverUrl: string;
let answer: Answer = { status: 200 };
const seen: IncomingMessage[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req);
    res.statusCode = answer.status;
    if (answer.raw !== undefined) {
      res.setHeader('content-type', answer.raw.contentType);
      res.end(answer.raw.text);
      return;
    }
    if (answer.body === undefined) {
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

afterEach(() => {
  seen.length = 0;
  answer = { status: 200 };
});

async function lookupFailure(next: Answer): Promise<unknown> {
  answer = next;
  const { client, projectId: brainId } = daemonPublicApi(serverUrl);
  return client.brains.documents.lookup({ brainId, path: 'notes/a.md' }).then(
    () => {
      throw new Error('expected the lookup to fail');
    },
    (err: unknown) => err,
  );
}

function orpcError(code: string, message: string, data?: unknown): unknown {
  return { defined: data !== undefined, code, message, ...(data === undefined ? {} : { data }) };
}

function legacyNotFound(message: string): unknown {
  return { defined: true, code: 'NOT_FOUND', message };
}

async function closedPortUrl(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve, reject) =>
    probe.close((err) => (err ? reject(err) : resolve())),
  );
  return `http://127.0.0.1:${port}`;
}

async function transportFailure(thrown: unknown): Promise<unknown> {
  const { client, projectId: brainId } = daemonPublicApi(BRAIN_URL, {
    fetch: async () => {
      throw thrown;
    },
  });
  return client.brains.documents.lookup({ brainId, path: 'notes/a.md' }).then(
    () => {
      throw new Error('expected the lookup to fail');
    },
    (err: unknown) => err,
  );
}

describe('daemonPublicApi', () => {
  test('a local server is read at its root through the local brain alias', async () => {
    answer = { status: 200, body: NOTES_A_METADATA };
    const { client, projectId: brainId } = daemonPublicApi(`${serverUrl}/`);

    await expect(client.brains.documents.lookup({ brainId, path: 'notes/a.md' })).resolves.toEqual(
      NOTES_A_METADATA,
    );

    expect(brainId).toBe('local');
    expect(seen.map((req) => req.url)).toEqual([
      '/v1/brains/local/documents/lookup?path=notes%2Fa.md',
    ]);
  });

  test('a cloud brain is read under its brain path, by its id, through the transport', async () => {
    const sent: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const transport: DaemonTransport = {
      fetch: async (url, init) => {
        sent.push({ url, init });
        return Response.json({ document: NOTES_A, content: '# A\n', etag: '"sha256-a"' });
      },
    };
    const { client, projectId: brainId, requestId } = daemonPublicApi(BRAIN_URL, transport);

    const read = await client.brains.documents.content.lookup({ brainId, path: 'notes/a.md' });

    expect(read.content).toBe('# A\n');
    expect(brainId).toBe(BRAIN_ID);
    expect(sent.map((request) => request.url)).toEqual([
      `https://cloud.example.com/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/documents/content?path=notes%2Fa.md`,
    ]);
    expect(sent[0]?.init?.redirect).toBe('error');
    expect(new Headers(sent[0]?.init?.headers).get('x-request-id')).toBe(requestId);
    expect(sent[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  test('each call sends its own request id, and a failed read names the id the server saw', async () => {
    expect(daemonPublicApi(serverUrl).requestId).not.toBe(daemonPublicApi(serverUrl).requestId);
    answer = { status: 503, body: orpcError('SERVICE_UNAVAILABLE', 'Down for maintenance') };
    const failure = await readServerText(serverUrl, 'notes/a.md').then(
      () => new Error('expected the read to fail'),
      (err: unknown) => err,
    );
    const sent = seen[0]?.headers['x-request-id'];
    expect(sent).toMatch(/^[0-9a-f-]{36}$/);
    expect(classifyFailure(failure, 'reconcile-doc').detail).toBe(
      `document read notes/a.md failed: 503 Down for maintenance (request ${sent})`,
    );
  });

  test('without a transport a redirect is refused and no second address is asked', async () => {
    const elsewhere: string[] = [];
    const target = createServer((req, res) => {
      elsewhere.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          document: { id: 'doc-a', path: 'a.md', title: 'a' },
          content: 'moved',
          etag: '"sha256-a"',
        }),
      );
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    const redirecting = createServer((req, res) => {
      res.writeHead(302, { location: `${targetUrl}${req.url}` }).end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    try {
      const redirectingUrl = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
      const failure = await readServerText(redirectingUrl, 'a.md').then(
        () => new Error('expected the read to fail'),
        (err: unknown) => err,
      );
      expect(classifyFailure(failure, 'reconcile-doc')).toMatchObject({
        reason: 'unreachable',
        detail: expect.stringMatching(
          /^document read a\.md failed \(request [0-9a-f-]{36}\): fetch failed: unexpected redirect$/,
        ),
      });
      expect(elsewhere).toEqual([]);
    } finally {
      await Promise.all(
        [target, redirecting].map(
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((err) => (err ? reject(err) : resolve())),
            ),
        ),
      );
    }
  });

  test('a cloud transport refusal reaches the caller as the same authentication error', async () => {
    const refusal = new DaemonAuthenticationError('credential expired');
    const { client, projectId: brainId } = daemonPublicApi(BRAIN_URL, {
      fetch: async () => {
        throw refusal;
      },
    });

    const err = await client.brains.files
      .list({ params: { brainId }, query: { limit: 1 } })
      .catch((e) => e);

    expect(publicApiFailure(err, 'probe', 'req-1')).toBe(refusal);
    expect(isAuthFailure(publicApiFailure(err, 'probe', 'req-1'))).toBe(true);
  });

  describe('with a W3C propagator', () => {
    beforeAll(() => {
      propagation.setGlobalPropagator(new W3CTraceContextPropagator());
      context.setGlobalContextManager(new AsyncLocalStorageContextManager());
    });

    afterAll(() => {
      propagation.disable();
      context.disable();
    });

    test('every request carries the caller trace context', async () => {
      answer = { status: 200, body: NOTES_A_METADATA };
      const traceId = '0af7651916cd43dd8448eb211c80319c';
      const active = trace.setSpanContext(context.active(), {
        traceId,
        spanId: 'b7ad6b7169203331',
        traceFlags: 1,
      });
      const { client, projectId: brainId } = daemonPublicApi(serverUrl);

      await context.with(active, () =>
        client.brains.documents.lookup({ brainId, path: 'notes/a.md' }),
      );

      expect(seen[0]?.headers.traceparent).toContain(traceId);
    });
  });
});

describe('output this build does not know', () => {
  const localTransport: DaemonTransport = { fetch: (url, init) => fetch(url, init) };

  test('a document read takes the content of an answer whose other fields break the contract', async () => {
    answer = {
      status: 200,
      body: {
        document: { id: 'doc-a', path: 7, title: null, added: 1 },
        content: 'hello\n',
        etag: 7,
        added: 1,
      },
    };
    await expect(readServerText(serverUrl, 'a.md')).resolves.toBe('hello\n');
  });

  test.each([
    ['content that is not text', { document: { id: 'doc-a' }, content: 7 }],
    ['no content', { document: { id: 'doc-a' } }],
    ['a list', [{ content: 'hello' }]],
    ['an empty body', undefined],
  ])('a document read refuses an answer with %s', async (_name, body) => {
    answer = { status: 200, body };
    const failure = await readServerText(serverUrl, 'a.md').then(
      () => new Error('expected the read to fail'),
      (err: unknown) => err,
    );
    expect(classifyFailure(failure, 'reconcile-doc')).toEqual({
      reason: 'internal',
      owner: 'system',
      detail: `document read a.md was invalid: content (request ${seen[0]?.headers['x-request-id']})`,
    });
  });

  test.each([
    ['no document', { content: 'hello\n' }],
    ['a document without an id', { document: { path: 'a.md' }, content: 'hello\n' }],
    ['an empty document id', { document: { id: '' }, content: 'hello\n' }],
  ])('a document read refuses an answer with %s', async (_name, body) => {
    answer = { status: 200, body };
    const failure = await readServerText(serverUrl, 'a.md').then(
      () => new Error('expected the read to fail'),
      (err: unknown) => err,
    );
    expect(classifyFailure(failure, 'reconcile-doc')).toEqual({
      reason: 'internal',
      owner: 'system',
      detail: `document read a.md was invalid: document.id (request ${seen[0]?.headers['x-request-id']})`,
    });
  });

  test('the cloud preflight admits a page whose entries carry kinds this build does not know', async () => {
    answer = {
      status: 200,
      body: {
        items: [
          { kind: 'document', path: 'a.md', mediaKind: 'spreadsheet' },
          { kind: 'notebook', path: 'b' },
        ],
        nextCursor: null,
        folderRevision: null,
      },
    };
    await expect(preflightCloudBrain(serverUrl, localTransport)).resolves.toBeUndefined();
    expect(seen.map((req) => req.url)).toEqual(['/v1/brains/local/files?limit=1']);
  });

  test('the cloud preflight still fails on a refusal and on an unreachable server', async () => {
    answer = { status: 403, body: orpcError('FORBIDDEN', 'No access to this project') };
    const refused = await preflightCloudBrain(serverUrl, localTransport).then(
      () => new Error('expected the preflight to fail'),
      (err: unknown) => err,
    );
    expect(String(refused)).toBe(
      `Error: Cloud project preflight failed: 403 No access to this project (request ${seen[0]?.headers['x-request-id']})`,
    );
    const unreachable = await preflightCloudBrain(await closedPortUrl(), localTransport).then(
      () => new Error('expected the preflight to fail'),
      (err: unknown) => err,
    );
    expect(classifyFailure(unreachable, 'reconcile-doc').reason).toBe('unreachable');
  });
});

describe('isMissingDocument', () => {
  test('reads the resource a not-found answer names', async () => {
    expect(
      isMissingDocument(
        await lookupFailure({
          status: 404,
          body: orpcError('NOT_FOUND', 'Document not found', { resource: 'document' }),
        }),
      ),
    ).toBe(true);
    expect(
      isMissingDocument(
        await lookupFailure({
          status: 404,
          body: orpcError('NOT_FOUND', 'Gone missing', { resource: 'document' }),
        }),
      ),
    ).toBe(true);
    for (const data of [{ resource: 'brain' }, { resource: 'folder' }]) {
      expect(
        isMissingDocument(
          await lookupFailure({
            status: 404,
            body: orpcError('NOT_FOUND', 'Document not found', data),
          }),
        ),
        JSON.stringify(data),
      ).toBe(false);
    }
  });

  test('falls back to the message only for a server that names no resource', async () => {
    expect(
      isMissingDocument(
        await lookupFailure({ status: 404, body: legacyNotFound('Document not found') }),
      ),
    ).toBe(true);
    for (const message of ['Project not found', 'Route not found', 'Document not found.']) {
      expect(
        isMissingDocument(await lookupFailure({ status: 404, body: legacyNotFound(message) })),
        message,
      ).toBe(false);
    }
    expect(
      isMissingDocument(
        await lookupFailure({ status: 404, body: orpcError('NOT_FOUND', 'Route not found') }),
      ),
    ).toBe(false);
    expect(isMissingDocument(await lookupFailure({ status: 404 }))).toBe(false);
  });

  test.each([
    [500, 'INTERNAL_SERVER_ERROR', 'Document not found'],
    [500, 'INTERNAL_SERVER_ERROR', 'Project not found'],
    [409, 'CONFLICT', 'Document not found'],
    [409, 'CONFLICT', 'Project not found'],
  ] as const)(
    'a %i %s answer whose message is %s is not a missing document',
    async (status, code, message) => {
      expect(
        isMissingDocument(await lookupFailure({ status, body: orpcError(code, message) })),
      ).toBe(false);
      expect(
        isMissingDocument(
          await lookupFailure({
            status: 404,
            raw: { contentType: 'text/html', text: '<h1>Document not found</h1>' },
          }),
        ),
      ).toBe(false);
    },
  );
});

describe('publicApiFailure', () => {
  test('gives the operation, the status and the server reason once', async () => {
    const unavailable = classifyFailure(
      publicApiFailure(
        await lookupFailure({
          status: 503,
          body: orpcError('SERVICE_UNAVAILABLE', 'Project identity unavailable'),
        }),
        "Existence check for 'notes/a'",
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(unavailable).toEqual({
      reason: 'unreachable',
      owner: 'system',
      detail:
        "Existence check for 'notes/a' failed: 503 Project identity unavailable (request req-1)",
    });

    const rejected = classifyFailure(
      publicApiFailure(
        await lookupFailure({
          status: 400,
          body: orpcError('BAD_REQUEST', 'Invalid document name'),
        }),
        'document read a',
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(rejected).toEqual({
      reason: 'cloud-rejected',
      owner: 'system',
      detail: 'document read a failed: 400 Invalid document name (request req-1)',
    });

    const missingRoute = classifyFailure(
      publicApiFailure(
        await lookupFailure({ status: 404, body: orpcError('NOT_FOUND', 'Route not found') }),
        'document read a',
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(missingRoute).toEqual({
      reason: 'cloud-rejected',
      owner: 'system',
      detail: 'document read a failed: 404 Route not found (request req-1)',
    });
  });

  test('names a proxy answer by its status once', async () => {
    const proxy = classifyFailure(
      publicApiFailure(await lookupFailure({ status: 502 }), 'document read a', 'req-1'),
      'reconcile-doc',
    );
    expect(proxy).toEqual({
      reason: 'unreachable',
      owner: 'system',
      detail: 'document read a failed: 502 Bad Gateway (request req-1)',
    });

    const html = classifyFailure(
      publicApiFailure(
        await lookupFailure({
          status: 404,
          raw: { contentType: 'text/html', text: '<h1>Not Found</h1>' },
        }),
        'document read a',
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(html).toEqual({
      reason: 'cloud-rejected',
      owner: 'system',
      detail: 'document read a failed: 404 Not Found (request req-1)',
    });
  });

  test('reports an unreadable body as invalid for its subject', async () => {
    const unreadable = classifyFailure(
      publicApiFailure(
        await lookupFailure({
          status: 200,
          raw: { contentType: 'application/json', text: '{"docName":' },
        }),
        'document read a',
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(unreadable.reason).toBe('internal');
    expect(unreadable.detail).toMatch(/^document read a was invalid \(request req-1\): \S/);
    expect(unreadable.detail.split('document read a').length).toBe(2);
    expect(unreadable.detail).not.toMatch(/was invalid: .*was invalid/);
  });

  test('passes an unreachable server through unchanged', async () => {
    const { client, projectId: brainId } = daemonPublicApi(await closedPortUrl());
    const err = await client.brains.documents.lookup({ brainId, path: 'a.md' }).catch((e) => e);

    expect(publicApiFailure(err, 'document read a', 'req-1')).toBe(err);
    expect(classifyFailure(err, 'reconcile-doc').reason).toBe('unreachable');
    expect(classifyFailure(err, 'reconcile-doc').detail).toMatch(/ECONNREFUSED/);
  });

  test('passes an abort and a timeout through unchanged', async () => {
    for (const thrown of [
      new DOMException('The operation was aborted.', 'AbortError'),
      new DOMException('The operation timed out.', 'TimeoutError'),
    ]) {
      const err = await transportFailure(thrown);
      expect(publicApiFailure(err, 'document read a', 'req-1')).toBe(thrown);
      expect(classifyFailure(thrown, 'reconcile-doc').reason).toBe('unreachable');
    }
  });

  test('names the operation on a transport failure the failure classes cannot identify', async () => {
    const redirected = classifyFailure(
      publicApiFailure(
        await transportFailure(
          new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
        ),
        'document read a',
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(redirected).toEqual({
      reason: 'unreachable',
      owner: 'system',
      detail: 'document read a failed (request req-1): fetch failed: unexpected redirect',
    });

    const other = classifyFailure(
      publicApiFailure(
        await transportFailure(new Error('socket closed')),
        'document read a',
        'req-1',
      ),
      'reconcile-doc',
    );
    expect(other).toEqual({
      reason: 'internal',
      owner: 'system',
      detail: 'document read a failed (request req-1): socket closed',
    });
  });
});
