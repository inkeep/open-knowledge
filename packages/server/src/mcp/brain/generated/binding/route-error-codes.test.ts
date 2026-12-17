import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  BrainActionDeniedError,
  causeError,
  SearchRefusedError,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test } from 'vitest';
import type {
  CommentsApiProviders,
  CommentsProviderFailure,
} from '../../../../comments/providers.ts';
import {
  InvalidLinkQueryError,
  LinkIndexBuildingError,
  LinkIndexUnavailableError,
} from '../../../../link-graph-errors.ts';
import type { LinkGraphReads } from '../../../../link-graph-reads.ts';
import type { BrainPublicAuthorization } from '../../../../public-api/brain-authorization.ts';
import { createBrainCommentsPublicApi } from '../../../../public-api/comments.ts';
import { createBrainDocumentsPublicApi } from '../../../../public-api/documents.ts';
import { createBrainLinkGraphPublicApi } from '../../../../public-api/link-graph.ts';
import { createBrainSearchPublicApi } from '../../../../public-api/search.ts';
import {
  type BrainVersionHistory,
  VersionHistoryUnavailableError,
} from '../../../../public-api/version-history.ts';
import { publicActionRefusalError } from '../../../../public-brain-actions.ts';
import { createSkillRegistryApi } from '../../../../skill-registry-api.ts';
import { parseDocId } from '../../../../storage/doc-id.ts';
import { connectInMemoryMcpClient } from '../../../client.test-helper.ts';
import { registerGeneratedBrainTool } from './brain-host.ts';
import { inProcessBinding } from './in-process.ts';
import type { ForwardedAgentIdentity } from './types.ts';

const connections: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

async function called(
  name: 'search' | 'comments' | 'versions' | 'links' | 'skills' | 'skill_registry',
  serve: (request: Request) => Promise<Response>,
  served: readonly string[],
  args: Record<string, unknown>,
  identity?: ForwardedAgentIdentity,
) {
  const binding = inProcessBinding({
    host: serve,
    served: new Set(served),
    identity: { connectionType: 'local_mcp', ...identity },
  });
  const connection = await connectInMemoryMcpClient((server) =>
    registerGeneratedBrainTool(
      server,
      { projectId: 'local', binding },
      name,
      new AbortController().signal,
    ),
  );
  connections.push(connection);
  const result = await connection.client.callTool({ name, arguments: args });
  const { error } = result.structuredContent as {
    error?: { code: string; message?: string; retryable?: boolean; data?: { reason?: string } };
  };
  return {
    code: error?.code,
    message: error?.message,
    retryable: error?.retryable,
    reason: error?.data?.reason,
  };
}

function search(thrown: unknown) {
  const serve = createBrainSearchPublicApi({
    projectId: 'local',
    search: {
      buildSearchResponse: async () => {
        throw thrown;
      },
    } as never,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
    }),
  });
  return called('search', async (request) => serve(request), ['brains.search'], {
    query: 'wine',
  });
}

test('the search tool answers a query too costly to check with the route code', async () => {
  expect(await search(new SearchRefusedError('work_cap'))).toMatchObject({
    code: 'search-too-broad',
    retryable: false,
  });
});

test('the search tool answers an index that cannot answer yet with the route code', async () => {
  expect(
    await search(
      causeError('DERIVED_INDEX_BUILDING', {
        message: 'Project search index is building',
        data: { retryAfterSeconds: 2 },
      }),
    ),
  ).toMatchObject({
    code: 'derived-index-building',
    retryable: true,
  });
});

function links(
  thrown: unknown,
  op: Record<string, unknown> = { kind: 'list_backlinks', path: 'guides/setup.md' },
) {
  const serve = createBrainLinkGraphPublicApi({
    projectId: 'local',
    links: {
      backlinks: async () => {
        throw thrown;
      },
      backlinksPage: async () => {
        throw thrown;
      },
    } as unknown as LinkGraphReads,
    registry: {
      resolvePath: (path) =>
        path === 'guides/setup.md'
          ? { ok: true, id: 'doc-setup', path: storedDocumentPath('guides/setup.md') }
          : { ok: false, reason: 'not-found' },
      pathForId: (id) => (id === 'doc-setup' ? storedDocumentPath('guides/setup.md') : undefined),
    },
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
    }),
  });
  return called('links', async (request) => serve(request), ['brains.links.backlinks.list'], {
    op,
  });
}

test.each([
  {
    name: 'a link index that is building',
    thrown: new LinkIndexBuildingError(2),
    expected: {
      code: 'derived-index-building',
      retryable: true,
      message: expect.stringMatching(/Wait 2 seconds, then try again\.$/),
    },
  },
  {
    name: 'a link index that cannot answer for now',
    thrown: new LinkIndexUnavailableError('Link index read failed', true),
    expected: { code: 'api-unavailable', retryable: true },
  },
  {
    name: 'a host without a link index',
    thrown: new LinkIndexUnavailableError('No link index', false),
    expected: {
      code: 'api-unavailable',
      retryable: false,
      message: expect.stringMatching(/Tell the user rather than retrying\.$/),
    },
  },
  {
    name: 'an unsafe document name',
    thrown: new InvalidLinkQueryError('Invalid path.'),
    expected: { code: 'invalid-request', retryable: false },
  },
])('the links tool answers $name with the route code', async ({ thrown, expected }) => {
  expect(await links(thrown)).toMatchObject(expected);
});

test.each([
  {
    name: 'a path that names no page',
    op: { kind: 'list_backlinks', path: 'guides/missing.md' },
    expected: { code: 'not-found', retryable: false },
  },
])('the links tool answers $name with the route code', async ({ op, expected }) => {
  expect(await links(new Error('the link index is never read'), op)).toMatchObject(expected);
});

const COMMENT_PROCEDURES = [
  'brains.comments.get',
  'brains.comments.create',
  'brains.comments.update',
  'brains.comments.messages.update',
  'brains.comments.messages.delete',
];

function comments(
  op: Record<string, unknown>,
  failure?: CommentsProviderFailure,
  identity?: ForwardedAgentIdentity,
) {
  const failed = async () => failure ?? ({ ok: false, reason: 'thread-not-found' } as const);
  const providers: CommentsApiProviders = {
    list: async () => ({ ok: true, threads: [], nextCursor: null }),
    counts: failed,
    read: failed,
    update: failed,
    deleteThread: failed,
    editMessage: failed,
    deleteMessage: failed,
    applyOperation: async () => failure ?? ({ ok: false, reason: 'document-not-found' } as const),
  };
  const serve = createBrainCommentsPublicApi({
    projectId: 'local',
    providers,
    registry: {
      resolvePath: () => ({ ok: true, id: 'document-1', path: storedDocumentPath('notes/a.md') }),
      pathForId: () => storedDocumentPath('notes/a.md'),
    },
    documents: {
      readDoc: async () =>
        ({ ok: true, content: 'Once here. Twice here.', docExt: '.md', lifecycle: null }) as never,
    },
    authorize: async () =>
      ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', displayName: 'Pat', source: 'test' },
        client: { id: 'client' },
      }) as BrainPublicAuthorization,
  });
  return called('comments', serve, COMMENT_PROCEDURES, { op }, identity);
}

const agent = { connectionId: 'connection-1', agentName: 'claude' };
const create = { kind: 'create', path: 'notes/a.md', visibility: 'shared', body: 'Note' };

test.each([
  {
    name: 'a passage quote that appears more than once',
    call: () => comments({ ...create, target: { kind: 'text', quote: 'here' } }, undefined, agent),
    expected: { code: 'comment-passage-not-found', retryable: false },
  },
  {
    name: 'a text target without a quote',
    call: () => comments({ ...create, target: { kind: 'text' } }, undefined, agent),
    expected: { code: 'invalid-request', retryable: false },
  },
  {
    name: 'a body over the comment length limit',
    call: () =>
      comments({ ...create, target: { kind: 'document' } }, { ok: false, reason: 'too-large' }),
    expected: { code: 'payload-too-large', retryable: false },
  },
  {
    name: 'deleting the last message of a thread',
    call: () =>
      comments(
        { kind: 'delete_message', threadId: 'thread-1', messageId: 'message-1' },
        { ok: false, reason: 'last-message' },
      ),
    expected: { code: 'last-message-not-deletable', retryable: false },
  },
  {
    name: 'a thread the caller cannot see',
    call: () => comments({ kind: 'update', threadId: 'thread-1', status: 'resolved' }),
    expected: { code: 'comment-thread-not-found', retryable: false },
  },
  {
    name: 'a thread on a page the caller can read but not comment on',
    call: () =>
      comments(
        { kind: 'get', threadId: 'thread-1' },
        {
          ok: false,
          reason: 'forbidden',
          refusal: publicActionRefusalError(
            new BrainActionDeniedError('permission', {
              permission: 'can_comment',
              reasons: ['insufficient_role'],
            }),
            { scope: 'document' },
          ),
        },
      ),
    expected: { code: 'insufficient-role', retryable: false },
  },
  {
    name: 'an edit the caller may not make',
    call: () =>
      comments(
        { kind: 'update_message', threadId: 'thread-1', messageId: 'message-1', body: 'x' },
        { ok: false, reason: 'forbidden' },
      ),
    expected: { code: 'forbidden', retryable: false },
  },
  {
    name: "an edit of someone else's message",
    call: () =>
      comments(
        { kind: 'update_message', threadId: 'thread-1', messageId: 'message-1', body: 'x' },
        { ok: false, reason: 'not-author' },
      ),
    expected: { code: 'not-author', retryable: false },
  },
])('the comments tool answers $name with the route code', async ({ call, expected }) => {
  expect(await call()).toMatchObject(expected);
});

const NOTES_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';
const MISSING_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0zzzz';

function versions(op: Record<string, unknown>, history: BrainVersionHistory) {
  const serve = createBrainDocumentsPublicApi({
    projectId: 'local',
    documents: {
      exists: (name) => name === 'notes/a.md',
      readDoc: async () =>
        ({ ok: true, content: '# A\n', docExt: '.md', lifecycle: null }) as never,
    },
    registry: {
      list: () => [storedDocumentPath('notes/a.md')],
      idForPath: (name) => (name === 'notes/a.md' ? parseDocId(NOTES_ID) : undefined),
      pathForId: (id) => (id === NOTES_ID ? storedDocumentPath('notes/a.md') : undefined),
      folderGraph: () => [],
    },
    history,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
    }),
  });
  return called(
    'versions',
    serve,
    ['brains.documents.versions.list', 'brains.documents.versions.get'],
    { op },
  );
}

const noVersion: BrainVersionHistory = {
  listHistory: async (request) => ({
    entries: [],
    total: 0,
    hasMore: false,
    ...(request.docId === NOTES_ID ? {} : { document: 'absent' as const }),
  }),
  readVersionContent: async (request) => ({
    ok: false,
    reason: 'not-found',
    ...(request.docId === NOTES_ID ? {} : { document: 'absent' as const }),
  }),
};

const unavailable: BrainVersionHistory = {
  listHistory: async () => {
    throw new VersionHistoryUnavailableError('Not ready.');
  },
  readVersionContent: async () => {
    throw new VersionHistoryUnavailableError('Not ready.');
  },
};

test.each([
  {
    name: 'a version the document does not have',
    op: { kind: 'get_document', documentId: NOTES_ID, version: 'v-9' },
    history: noVersion,
    expected: { code: 'version-not-found', retryable: false },
  },
  {
    name: 'a document the project does not have',
    op: { kind: 'list_document', documentId: MISSING_ID },
    history: noVersion,
    expected: { code: 'document-not-found', retryable: false },
  },
  {
    name: 'a history that cannot be read right now',
    op: { kind: 'list_document', documentId: NOTES_ID },
    history: unavailable,
    expected: { code: 'api-unavailable', retryable: true },
  },
])('the versions tool answers $name with the route code', async ({ op, history, expected }) => {
  expect(await versions(op, history)).toMatchObject(expected);
});

test('the versions tool lists a document with no edits yet without an error', async () => {
  expect(await versions({ kind: 'list_document', documentId: NOTES_ID }, noVersion)).toEqual({
    code: undefined,
    message: undefined,
    retryable: undefined,
    reason: undefined,
  });
});

test('the skill_registry tool answers skills.sh being unreachable with the route code', async () => {
  const settings = createSkillRegistryApi({
    projectDir: mkdtempSync(join(tmpdir(), 'ok-registry-')),
    projectId: 'local',
    fetch: (async () => new Response('busy', { status: 503 })) as typeof fetch,
  });
  expect(
    await called(
      'skill_registry',
      async (request) => settings.app.fetch(request),
      ['skillRegistry.search', 'skillRegistry.discover', 'skillRegistry.get'],
      { op: { kind: 'search', query: 'pdf' } },
    ),
  ).toMatchObject({
    code: 'registry-unreachable',
    retryable: true,
    message: expect.stringMatching(/Wait \d+ seconds, then try again\.$/),
  });
});
