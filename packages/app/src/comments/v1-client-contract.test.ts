import { publicApiOpenApiDocument } from '@inkeep/openknowledge-core/public-api-openapi';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  applyCommentOperation,
  createCommentThread,
  deleteCommentMessage,
  deleteCommentThread,
  editCommentMessage,
  listCommentThreads,
  readCommentThread,
  replyToCommentThread,
  updateCommentThread,
} from './v1-client';

const BRAIN_ROUTES = '/v1/brains/';

const READ_THROUGH_THEIR_THREAD = ['brains_comments_messages_get'];

interface ServedOperation {
  readonly operationId: string;
  readonly method: string;
  readonly template: string;
}

interface IssuedRequest {
  readonly method: string;
  readonly path: string;
}

const WRAPPERS: readonly (readonly [string, string, () => Promise<unknown>])[] = [
  [
    'listCommentThreads',
    'brains_comments_list',
    () => listCommentThreads({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023' }),
  ],
  [
    'createCommentThread',
    'brains_comments_create',
    () =>
      createCommentThread({
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        target: { kind: 'text' },
        visibility: 'shared',
        body: 'why?',
      }),
  ],
  [
    'applyCommentOperation',
    'brains_comments_create',
    () =>
      applyCommentOperation({
        kind: 'create',
        operationId: '00000000-0000-4000-8000-000000000001',
        clientCreatedAt: 1,
        payload: {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
          target: { kind: 'text' },
          visibility: 'shared',
          body: 'why?',
        },
      }),
  ],
  [
    'applyCommentOperation reply',
    'brains_comments_messages_create',
    () =>
      applyCommentOperation({
        kind: 'reply',
        operationId: '00000000-0000-4000-8000-000000000001',
        threadId: 'thread-1',
        payload: { body: 'because' },
      }),
  ],
  [
    'applyCommentOperation edit',
    'brains_comments_messages_update',
    () =>
      applyCommentOperation({
        kind: 'edit',
        operationId: '00000000-0000-4000-8000-000000000001',
        threadId: 'thread-1',
        messageId: 'message-1',
        payload: { body: 'because of this' },
      }),
  ],
  ['readCommentThread', 'brains_comments_get', () => readCommentThread('thread-1')],
  [
    'updateCommentThread',
    'brains_comments_update',
    () => updateCommentThread('thread-1', { status: 'resolved' }),
  ],
  ['deleteCommentThread', 'brains_comments_delete', () => deleteCommentThread('thread-1')],
  [
    'replyToCommentThread',
    'brains_comments_messages_create',
    () => replyToCommentThread('thread-1', { body: 'because' }),
  ],
  [
    'editCommentMessage',
    'brains_comments_messages_update',
    () => editCommentMessage('thread-1', 'message-1', { body: 'because of this' }),
  ],
  [
    'deleteCommentMessage',
    'brains_comments_messages_delete',
    () => deleteCommentMessage('thread-1', 'message-1'),
  ],
];

function servedCommentOperations(): ServedOperation[] {
  const { paths } = publicApiOpenApiDocument as {
    paths: Record<string, Record<string, { operationId?: string; tags?: string[] }>>;
  };
  return Object.entries(paths)
    .filter(([template]) => template.startsWith(BRAIN_ROUTES))
    .flatMap(([template, operations]) =>
      Object.entries(operations)
        .filter(([, operation]) => operation.tags?.includes('comments'))
        .map(([method, operation]) => ({
          operationId: String(operation.operationId),
          method,
          template,
        })),
    );
}

function literalSegments(template: string): number {
  return template.split('/').filter((segment) => !segment.startsWith('{')).length;
}

function matchesTemplate(template: string, path: string): boolean {
  const declared = template.split('/');
  const actual = path.split('/');
  if (declared.length !== actual.length) return false;
  return declared.every(
    (segment, index) =>
      (segment.startsWith('{') && segment.endsWith('}')) || segment === actual[index],
  );
}

function servedOperationFor({ method, path }: IssuedRequest): string | null {
  const [match] = servedCommentOperations()
    .filter((operation) => operation.method === method && matchesTemplate(operation.template, path))
    .sort((a, b) => literalSegments(b.template) - literalSegments(a.template));
  return match?.operationId ?? null;
}

const requests: IssuedRequest[] = [];

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:4000', pathname: '/', protocol: 'http:' },
  });
  setBrowserBrainId('12345678-1234-4234-8234-123456789012');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ method: String(init.method).toLowerCase(), path: new URL(url).pathname });
      return Response.json(
        { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
        { status: 503 },
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

describe('the browser client against the served comments API', () => {
  test.each(WRAPPERS)(
    '%s sends one request, to the served %s operation',
    async (_wrapper, operationId, call) => {
      await call();

      expect(requests.map(servedOperationFor)).toEqual([operationId]);
    },
  );

  test('the wrappers reach every served comments operation but the reply read, which the app reads through its thread', () => {
    const served = servedCommentOperations().map(({ operationId }) => operationId);
    expect(served).toEqual(expect.arrayContaining(READ_THROUGH_THEIR_THREAD));
    expect([...new Set(WRAPPERS.map(([, operationId]) => operationId))].sort()).toEqual(
      served.filter((operationId) => !READ_THROUGH_THEIR_THREAD.includes(operationId)).sort(),
    );
  });
});
