import { randomUUID } from 'node:crypto';
import { Document, type Hocuspocus as HocuspocusServer } from '@hocuspocus/server';
import { COMMENT_THREAD_MARK_NAME, DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  BrainActionDeniedError,
  classifyPublicApiError,
  createPublicApiClient,
  paginate,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import type { DocumentCapabilityInputs } from '@inkeep/openknowledge-core/public-api/capabilities';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { ORPCError } from '@orpc/server';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment } from '@tiptap/y-tiptap';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import * as z from 'zod';
import { writeDocumentThroughEdit } from '../acp/document-write.ts';
import type { EffectValue } from '../activity-log.ts';
import type { RawWriterId } from '../agent-id.ts';
import {
  AgentSessionCapacityError,
  type AgentSessionManager,
  applyAgentMarkdownWrite,
  DocumentClosingError,
} from '../agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type DocumentRequestAccess,
} from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import {
  type BrainEdit,
  type BrainEditingDependencies,
  type BrainEditRequest,
  editBrainDocument,
  editBrainDocumentWithSource,
  StaleEtagError,
} from '../brain-editing.ts';
import { CommittedChangeError, operationProblem } from '../brain-operation-error.ts';
import { BrainBusyError, BrainWorkBudget } from '../brain-work-budget.ts';
import { ConcurrentOverwriteRefusedError } from '../concurrent-overwrite-refused-error.ts';
import { DocumentInConflictError } from '../conflict-errors.ts';
import { asCli } from '../connection-type.test-helper.ts';
import { everyDocumentGranted } from '../document-grants.test-helper.ts';
import { withApiRequestTelemetry } from '../http/api-telemetry.ts';
import { resolveActor } from '../identity/resolve-actor.ts';
import { writerPresenceKey } from '../identity/writer-presence-key.ts';
import { LinkIndexBuildingError } from '../link-graph-errors.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import { apiCallFailed } from '../mcp/brain/federated/relay.ts';
import type { AgentPresenceWriter } from '../mcp/brain/shared/presence.ts';
import { uploadedAsset } from '../mcp/brain/tools/uploaded-asset.test-helper.ts';
import { mdManager, schema } from '../md-manager.ts';
import { getMetrics } from '../metrics.ts';
import { ResidentLimitError } from '../resident-limit.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { setupServerObservers } from '../server-observers.ts';
import { studioSkillDocuments } from '../skills-served/studio-documents.ts';
import { parseDocId } from '../storage/doc-id.ts';
import {
  createDocumentReadService,
  type DocumentReadService,
} from '../storage/document-read-service.ts';
import type { DocRegistry, FolderNode, RecordedTimes } from '../storage/providers.ts';
import {
  AgentWriteRefusedError,
  QUARANTINED_PAGE_DETAIL,
  QuarantinedDocumentError,
} from '../storage/providers.ts';
import { documentEtag } from '../version-hash.ts';
import { createWriteAdvisoryGate, type WriteAdvisoryGate } from '../write-advisory-gate.ts';
import { WRITE_TIMEOUT_MS } from './boundary.ts';
import { brainAuthorization } from './brain-authorization.test-helper.ts';
import { type BrainPublicAuthorization, localBrainAuthorizer } from './brain-authorization.ts';
import { createDocumentEditIdempotency } from './document-edits.ts';
import { type BrainDocumentsPublicApiOptions, createBrainDocumentsPublicApi } from './documents.ts';
import { createKeyedChangeLedger } from './keyed-changes.ts';
import type { BrainVersionHistory } from './version-history.ts';

const RECORDED_AT = Date.UTC(2026, 7, 1);
const RECORDED_AT_ISO = new Date(RECORDED_AT).toISOString();

function recordedAt(names: readonly string[], graph: readonly FolderNode[] = []): RecordedTimes {
  const documents = new Map(
    names.map((name): [DocumentPath, number] => [storedDocumentPath(name), RECORDED_AT]),
  );
  const folders = new Map<string, number>();
  const files = new Map<string, number>();
  for (const node of graph) {
    for (const folder of node.childFolders) folders.set(folder, RECORDED_AT);
    for (const documentPath of node.docs) documents.set(documentPath, RECORDED_AT);
    for (const asset of node.assets ?? []) files.set(asset.path, RECORDED_AT);
  }
  return { folders, documents, files, links: new Map() };
}

const SENTINEL = 'SENTINEL-documents SELECT content FROM docs WHERE token = okp_live_secret';
const ORIGIN = 'https://project.example';
const NAMES = ['notes/two.md', 'notes/one.md', '__system__', 'alpha.md'].map(storedDocumentPath);
const ID_STEM = 'doc_01jcx3r7m8e9fq2v5w6yz0';
const NAME_IDS = new Map([
  [storedDocumentPath('notes/two.md'), `${ID_STEM}aaa2`],
  [storedDocumentPath('notes/one.md'), `${ID_STEM}aaa1`],
  [storedDocumentPath('alpha.md'), `${ID_STEM}aaa3`],
]);
const BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0brn1';
const ONE_ID = `${ID_STEM}aaa1`;
const ALPHA_FIXTURE_ID = `${ID_STEM}aaa3`;
const FIXTURE_IDS = new Map(NAME_IDS);

function fixtureIdOf(name: DocumentPath): string {
  const known = FIXTURE_IDS.get(name);
  if (known !== undefined) return known;
  const id = `${ID_STEM}n${String(FIXTURE_IDS.size).padStart(3, '0')}`;
  FIXTURE_IDS.set(name, id);
  return id;
}
const NO_SUCH_ID = `${ID_STEM}zzzz`;

const logged: { level: string; data: unknown }[] = [];

beforeEach(() => {
  logged.length = 0;
  const record = (name: string, level: string) => (data: unknown) => {
    if (name === 'public-api') logged.push({ level, data });
  };
  setRuntimeLoggerFactory((name) => ({
    error: record(name, 'error'),
    warn: record(name, 'warn'),
    info: record(name, 'info'),
    debug: record(name, 'debug'),
  }));
});

function fixture(
  readDoc?: DocumentReadService['readDoc'],
  idForPath: (name: DocumentPath) => string | undefined = (name) => NAME_IDS.get(name),
  resolveLinkedPath?: (path: string) => string | undefined,
) {
  const authorize = vi.fn(
    async (): Promise<BrainPublicAuthorization> => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    }),
  );
  const handler = createBrainDocumentsPublicApi({
    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    documents: {
      exists: (name) => NAMES.includes(name),
      readDoc:
        readDoc ??
        (async (name) =>
          NAMES.includes(name)
            ? { ok: true, content: `# ${name}\n`, docExt: '.md', lifecycle: null }
            : { ok: false, reason: 'not-found' }),
    },
    registry: {
      list: () => NAMES,
      idForPath,
      pathForId: (id) => NAMES.find((name) => idForPath(name) === id),
      folderGraph: () => [],
      recordedTimes: () => recordedAt(NAMES),
      ...(resolveLinkedPath === undefined ? {} : { resolveLinkedPath }),
    },
    authorize,
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: ORIGIN,
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { handler, api, authorize };
}

function documentsApi(handler: (request: Request) => Promise<Response>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: ORIGIN,
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
}

const GRANTED = async (): Promise<BrainPublicAuthorization> => ({
  outcome: 'resolved',
  context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
});

const EVERY_DOCUMENT_ACTION_ALLOWED = {
  edit: { allowed: true, reasons: [] },
  comment: { allowed: true, reasons: [] },
  share: { allowed: true, reasons: [] },
};

function everyDocumentActionRefusedFor(reason: string) {
  return {
    edit: { allowed: false, reasons: [reason] },
    comment: { allowed: false, reasons: [reason] },
    share: { allowed: false, reasons: [reason] },
  };
}

const REVOKED = new ORPCError('FORBIDDEN', {
  message: 'Project access denied',
  data: { reason: 'permission', permission: 'can_view', retryable: false },
});

function revokedAfterFirstAnswer(inputs: DocumentCapabilityInputs) {
  let answered = false;
  return async (): Promise<DocumentCapabilityInputs> => {
    if (answered) throw REVOKED;
    answered = true;
    return inputs;
  };
}

const FILE_GUEST_ACCESS: DocumentRequestAccess = {
  scope: 'documents',
  grantedDocumentIds: everyDocumentGranted,
  documentAccess: {
    assertRequestCurrent() {},
    requireDocument: async (documentId) => ({ documentId, assertCurrent() {} }),
  },
};

const DOCUMENT_CALLERS = [
  {
    caller: 'a member editor',
    inputs: { kind: 'brain_role', role: 'editor', workspaceReadOnly: false },
    capabilities: EVERY_DOCUMENT_ACTION_ALLOWED,
  },
  {
    caller: 'a member viewer',
    inputs: { kind: 'brain_role', role: 'viewer', workspaceReadOnly: false },
    capabilities: everyDocumentActionRefusedFor('insufficient_role'),
  },
  {
    caller: 'a member editor in a read-only workspace',
    inputs: { kind: 'brain_role', role: 'editor', workspaceReadOnly: true },
    capabilities: everyDocumentActionRefusedFor('workspace_read_only'),
  },
  {
    caller: 'a guest the file was shared with',
    inputs: { kind: 'file_share', workspaceReadOnly: false },
    resourceAccess: FILE_GUEST_ACCESS,
    capabilities: everyDocumentActionRefusedFor('document_share_only'),
  },
] as const satisfies readonly {
  readonly caller: string;
  readonly inputs: DocumentCapabilityInputs;
  readonly resourceAccess?: DocumentRequestAccess;
  readonly capabilities: object;
}[];

describe('what a document reply says the caller can do', () => {
  test.each(DOCUMENT_CALLERS)(
    'every read that answers a document tells $caller what they can do with it',
    async ({ inputs, capabilities, ...caller }) => {
      const { api, authorize } = fixture();
      authorize.mockResolvedValue({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        ...('resourceAccess' in caller ? { resourceAccess: caller.resourceAccess } : {}),
        documentCapabilityInputs: async () => inputs,
      });
      const named = { brainId: 'local', documentId: ONE_ID };

      expect((await api.brains.documents.get(named)).capabilities).toEqual(capabilities);
      expect(
        (await api.brains.documents.lookup({ brainId: 'local', path: 'notes/one.md' }))
          .capabilities,
      ).toEqual(capabilities);
      expect((await api.brains.documents.content.get(named)).document.capabilities).toEqual(
        capabilities,
      );
      expect((await api.brains.documents.headings.list(named)).document.capabilities).toEqual(
        capabilities,
      );
    },
  );

  test('a local server, which has no roles or sharing, answers a document without capabilities', async () => {
    const { api, authorize } = fixture();
    authorize.mockImplementation(localBrainAuthorizer(BRAIN_ID));
    const named = { brainId: 'local', documentId: ONE_ID };

    expect(await api.brains.documents.get(named)).not.toHaveProperty('capabilities');
    expect((await api.brains.documents.content.get(named)).document).not.toHaveProperty(
      'capabilities',
    );
  });
});

describe('brain documents public API', () => {
  test.each([
    `${ALPHA_FIXTURE_ID}/content`,
    'content?path=alpha.md',
    `${ALPHA_FIXTURE_ID}/headings`,
  ])(
    'a read of a page refused after rebuild crashes answers a lasting refusal that names the quarantine: %s',
    async (route) => {
      const { handler } = fixture(async () => {
        throw new QuarantinedDocumentError();
      });

      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${route}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );

      expect(response.status).toBe(413);
      expect(response.headers.get('retry-after')).toBeNull();
      const body = (await response.json()) as { message: string; data: { type: string } };
      expect(body.data.type).toBe('urn:openknowledge:error:payload-too-large');
      expect(body.message).toContain(QUARANTINED_PAGE_DETAIL);
      expect(body.message).not.toContain('512 KiB');
    },
  );

  test('reads through the shared public contract', async () => {
    const { api } = fixture();
    const document = await api.brains.documents.get({ brainId: 'local', documentId: ONE_ID });
    expect(document).toEqual({
      kind: 'document',
      id: ONE_ID,
      brainId: BRAIN_ID,
      path: 'notes/one.md',
      title: 'notes/one',
      documentType: 'markdown',
      size: 0,
      version: expect.any(String),
      executable: false,
      createdAt: RECORDED_AT_ISO,
      updatedAt: RECORDED_AT_ISO,
    });
    expect(await api.brains.documents.lookup({ brainId: 'local', path: 'notes/one.md' })).toEqual(
      document,
    );

    const byPath = await api.brains.documents.content.lookup({
      brainId: 'local',
      path: 'notes/one.md',
    });
    expect(byPath).toEqual({
      document,
      content: '# notes/one.md\n',
      etag: expect.stringMatching(/^".*"$/),
    });
    expect(
      await api.brains.documents.content.get({ brainId: 'local', documentId: ONE_ID }),
    ).toEqual(byPath);
    expect(
      await api.brains.documents.headings.list({ brainId: 'local', documentId: ONE_ID }),
    ).toEqual({
      document,
      items: [{ level: 1, text: 'notes/one.md', slug: expect.any(String) }],
      nextCursor: null,
    });

    await expect(
      api.brains.documents.content.lookup({ brainId: 'local', path: '__system__' }),
    ).rejects.toMatchObject({ code: 'RESERVED_DOCUMENT_NAME' });
  });

  test.each([
    ['its ID', BRAIN_ID],
    ['the local alias', 'local'],
  ])(
    'a read that names the brain by %s answers the brain ID on every document',
    async (_, brainId) => {
      const { api } = fixture();
      const named = { brainId, documentId: ONE_ID };
      expect((await api.brains.documents.get(named)).brainId).toBe(BRAIN_ID);
      expect((await api.brains.documents.lookup({ brainId, path: 'notes/one.md' })).brainId).toBe(
        BRAIN_ID,
      );
      expect((await api.brains.documents.content.get(named)).document.brainId).toBe(BRAIN_ID);
      expect((await api.brains.documents.headings.list(named)).document.brainId).toBe(BRAIN_ID);
    },
  );

  test('a path names exactly one location, and a failed ID read is never retried as a path', async () => {
    const { api } = fixture();
    for (const path of ['notes/one', 'notes/one.mdx', 'Notes/one.md'])
      await expect(
        api.brains.documents.lookup({ brainId: 'local', path }),
        path,
      ).rejects.toMatchObject({ code: 'NOT_FOUND', data: { resource: 'document' } });
    await expect(
      api.brains.documents.get({ brainId: 'local', documentId: NO_SUCH_ID }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', data: { resource: 'document' } });
  });

  test('authorizes each request exactly once', async () => {
    const { api, authorize } = fixture();
    await api.brains.documents.lookup({ brainId: 'local', path: 'alpha.md' });
    await api.brains.documents.content.lookup({ brainId: 'local', path: 'alpha.md' });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  test('declares a missing brain and a missing document', async () => {
    const { handler } = fixture();
    const project = await handler(
      new Request(`${ORIGIN}/v1/brains/other/documents/lookup?path=alpha.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(project.status).toBe(404);
    expect(project.headers.get('cache-control')).toBe('no-store');
    expect(await project.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'Project not found',
      data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
    });
    const reads = (path: string, id: string) => [
      `content?path=${path}`,
      `lookup?path=${path}`,
      id,
      `${id}/content`,
      `${id}/headings`,
    ];
    for (const route of reads('alpha.md', ALPHA_FIXTURE_ID)) {
      const elsewhere = await handler(
        new Request(`${ORIGIN}/v1/brains/other/documents/${route}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(await elsewhere.json(), route).toEqual({
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
      });
    }
    for (const route of reads('missing.md', NO_SUCH_ID)) {
      const document = await handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${route}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(document.status, route).toBe(404);
      expect(await document.json(), route).toEqual({
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
      });
    }
    const route = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/absent`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(route.status).toBe(404);
    expect(await route.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('does not read the document when the client leaves during authorization', async () => {
    const authorizing = Promise.withResolvers<void>();
    const granted = Promise.withResolvers<BrainPublicAuthorization>();
    const readDoc = vi.fn<DocumentReadService['readDoc']>();
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: { exists: () => true, readDoc },
      registry: {
        list: () => NAMES,
        idForPath: (name) => NAME_IDS.get(name),
        pathForId: () => undefined,
        folderGraph: () => [],
        recordedTimes: () => recordedAt(NAMES),
      },
      authorize: () => {
        authorizing.resolve();
        return granted.promise;
      },
    });
    const client = new AbortController();
    const pending = handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=alpha.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
        signal: client.signal,
      }),
    );
    await authorizing.promise;
    client.abort();
    granted.resolve({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    });
    expect((await pending).status).toBe(499);
    expect(readDoc).not.toHaveBeenCalled();
  });

  test('masks a read fault and logs only bounded fields', async () => {
    const { handler } = fixture(async () => {
      throw new Error(SENTINEL);
    });
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=alpha.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    const body = await response.text();
    expect(response.status).toBe(500);
    const answered = JSON.parse(body);
    expect(answered).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: {
        type: 'urn:openknowledge:error:internal',
      },
    });
    expect(body).not.toContain('SENTINEL');
    for (const [, value] of response.headers) expect(value).not.toContain('SENTINEL');
    expect(logged).toEqual([
      {
        level: 'error',
        data: {
          procedure: 'brains.documents.content.lookup',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: response.headers.get('x-request-id'),
          cause: { name: 'Error', stack: expect.any(String) },
        },
      },
    ]);
  });

  test('logs the request id the boundary assigned', async () => {
    const { handler } = fixture(async () => {
      throw new Error(SENTINEL);
    });
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=alpha.md`, {
        headers: { 'openknowledge-connection-type': 'cli', 'x-request-id': 'req_01.abc-DEF' },
      }),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('x-request-id')).toBe('req_01.abc-DEF');
    expect(logged).toStrictEqual([
      {
        level: 'error',
        data: {
          procedure: 'brains.documents.content.lookup',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: 'req_01.abc-DEF',
          cause: { name: 'Error', stack: expect.any(String) },
        },
      },
    ]);
  });

  test.each([
    ['contains spaces', 'req id with spaces'],
    ['is too long', 'a'.repeat(129)],
    ['carries a sentinel', `x-${SENTINEL}`],
  ])('logs the request ID it answered in place of one that %s', async (_label, requestId) => {
    const { handler } = fixture(async () => {
      throw new Error(SENTINEL);
    });
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=alpha.md`, {
        headers: { 'openknowledge-connection-type': 'cli', 'x-request-id': requestId },
      }),
    );
    expect(response.status).toBe(500);
    const answered = response.headers.get('x-request-id');
    expect(answered).toMatch(/^[0-9a-f-]{36}$/);
    expect(logged).toStrictEqual([
      {
        level: 'error',
        data: {
          procedure: 'brains.documents.content.lookup',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: answered,
          cause: { name: 'Error', stack: expect.any(String) },
        },
      },
    ]);
  });

  test('stamps the document name and whether it exists on the request span', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      const { handler } = fixture();
      const traced = async (path: string) => {
        let status = 0;
        await withApiRequestTelemetry(
          { headers: {} },
          {
            method: 'GET',
            requestId: undefined,
            routeTemplate: '/v1/*',
            url: path,
            getStatus: () => status,
          },
          async () => {
            status = (
              await handler(
                new Request(`${ORIGIN}${path}`, {
                  headers: { 'openknowledge-connection-type': 'cli' },
                }),
              )
            ).status;
          },
        );
        const span = exporter.getFinishedSpans().at(-1);
        expect(span?.name).toBe('HTTP GET /v1/*');
        return span?.attributes;
      };
      for (const route of ['content', 'lookup']) {
        expect(await traced(`/v1/brains/local/documents/${route}?path=alpha.md`)).toMatchObject({
          'doc.name': 'alpha.md',
          'api.document.existence_source': 'seam',
          'http.response.status_code': 200,
        });
        expect(await traced(`/v1/brains/local/documents/${route}?path=missing.md`)).toMatchObject({
          'doc.name': 'missing.md',
          'api.document.existence_source': 'none',
          'http.response.status_code': 404,
        });
        const elsewhere = await traced(`/v1/brains/other/documents/${route}?path=alpha.md`);
        expect(elsewhere?.['http.response.status_code']).toBe(404);
        expect(elsewhere).not.toHaveProperty('doc.name');
        expect(elsewhere).not.toHaveProperty('api.document.existence_source');
      }
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
  });
});

describe('a path read of a page on disk that the brain has not taken in', () => {
  function admittingFixture(closing: boolean) {
    const admitted: string[] = [];
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: () => false,
        readDoc: async () => ({ ok: false, reason: 'not-found' }),
        admit: async (name) => {
          admitted.push(name);
        },
      },
      registry: {
        list: () => NAMES,
        idForPath: (name) => NAME_IDS.get(name),
        pathForId: () => undefined,
        folderGraph: () => [],
        recordedTimes: () => recordedAt(NAMES),
      },
      authorize: GRANTED,
      application: {
        sessionManager: { isClosingDocument: () => closing },
      } as unknown as BrainApplication,
    });
    return { handler, admitted };
  }

  test('answers 503 without taking it in while its document is closing', async () => {
    const open = admittingFixture(false);
    await open.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=on-disk.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(open.admitted).toEqual(['on-disk.md']);

    const closing = admittingFixture(true);
    const response = await closing.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=on-disk.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(429);
    expect(closing.admitted).toEqual([]);
  });
});

describe('document content etag', () => {
  test('binds the etag to the document, so another document at the same path with the same source has another tag', async () => {
    let occupant = ALPHA_FIXTURE_ID;
    const { api } = fixture(undefined, (name) =>
      name === 'alpha.md' ? occupant : NAME_IDS.get(name),
    );
    const before = await api.brains.documents.content.lookup({
      brainId: 'local',
      path: 'alpha.md',
    });
    occupant = `${ID_STEM}aaa9`;
    const after = await api.brains.documents.content.lookup({ brainId: 'local', path: 'alpha.md' });
    expect(after.content).toBe(before.content);
    expect(after.document.id).not.toBe(before.document.id);
    expect(after.etag).not.toBe(before.etag);
    expect(before.etag).toBe(documentEtag(ALPHA_FIXTURE_ID, '# alpha.md\n'));
  });

  test('keeps the etag when the document moves to another path', async () => {
    const paths = new Map([[ALPHA_FIXTURE_ID, storedDocumentPath('alpha.md')]]);
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: (name) => name === 'alpha.md' || name === 'moved/alpha.md',
        readDoc: async () => ({ ok: true, content: '# alpha\n', docExt: '.md', lifecycle: null }),
      },
      registry: {
        list: () => [storedDocumentPath('alpha.md')],
        idForPath: () => ALPHA_FIXTURE_ID,
        pathForId: (id) => paths.get(id),
        folderGraph: () => [],
        recordedTimes: () => recordedAt(['alpha.md', 'moved/alpha.md']),
      },
      authorize: GRANTED,
    });
    const api = documentsApi(handler);
    const before = await api.brains.documents.content.get({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
    });
    paths.set(ALPHA_FIXTURE_ID, storedDocumentPath('moved/alpha.md'));
    const after = await api.brains.documents.content.get({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
    });
    expect(after.document.path).toBe('moved/alpha.md');
    expect(after.etag).toBe(before.etag);
  });
});

const VERSION: TimelineEntry = {
  version: 'v-1',
  previousVersion: null,
  startedAt: '2026-10-12T00:00:00.000Z',
  endedAt: '2026-10-12T00:00:00.000Z',
  rename: null,
  contributors: [
    {
      createdBy: { id: 'usr_ada', name: 'Ada', image: null, email: 'ada@example.com' },
      actor: null,
    },
  ],
  summaries: [],
};

const ALPHA_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';
const SECRET_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0secr';
const NEVER_EXISTED_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0zzzz';
const SCOPED_IDS = new Map([
  [storedDocumentPath('alpha.md'), ALPHA_ID],
  [storedDocumentPath('nested/secret.md'), SECRET_ID],
]);

function singleDocumentFixture(options: {
  readonly name: DocumentPath;
  readonly id: string;
  readonly source: () => string;
}) {
  const handler = createBrainDocumentsPublicApi({
    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    documents: {
      exists: (name) => name === options.name,
      readDoc: async (name) =>
        name === options.name
          ? { ok: true, content: options.source(), docExt: '.md', lifecycle: null }
          : { ok: false, reason: 'not-found' },
    },
    registry: {
      list: () => [options.name],
      idForPath: (name) => (name === options.name ? options.id : undefined),
      pathForId: (id) => (id === options.id ? options.name : undefined),
      folderGraph: () => [],
      recordedTimes: () => recordedAt([options.name]),
    },
    authorize: GRANTED,
  });
  return { handler, api: documentsApi(handler) };
}

describe('document extensions', () => {
  test('headings never interpret editable text source as Markdown', async () => {
    const id = `${ID_STEM}aaa5`;
    const { api } = singleDocumentFixture({
      name: storedDocumentPath('script.py'),
      id,
      source: () => '# Configuration\nprint("exact")\n',
    });
    expect(await api.brains.documents.headings.list({ brainId: 'local', documentId: id })).toEqual({
      document: await api.brains.documents.get({ brainId: 'local', documentId: id }),
      items: [],
      nextCursor: null,
    });
  });

  test('headings page in document order, keep a cursor across an edit that leaves them, and refuse one from another document or after they change', async () => {
    const longId = `${ID_STEM}aaa6`;
    const otherId = `${ID_STEM}aaa7`;
    const long = storedDocumentPath('long.md');
    const other = storedDocumentPath('other.md');
    const sources = new Map([
      [long, Array.from({ length: 5 }, (_, index) => `# Heading ${index}\n`).join('')],
      [other, '# One\n# Two\n# Three\n'],
    ]);
    const ids = new Map([
      [long, longId],
      [other, otherId],
    ]);
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: (name) => sources.has(name),
        readDoc: async (name) => {
          const content = sources.get(name);
          return content === undefined
            ? { ok: false, reason: 'not-found' }
            : { ok: true, content, docExt: '.md', lifecycle: null };
        },
      },
      registry: {
        list: () => [...sources.keys()],
        idForPath: (name) => ids.get(name),
        pathForId: (id) => [...ids].find(([, candidate]) => candidate === id)?.[0],
        folderGraph: () => [],
        recordedTimes: () => recordedAt([...sources.keys()]),
      },
      authorize: GRANTED,
    });
    const api = documentsApi(handler);
    const read = { brainId: 'local', documentId: longId };

    const first = await api.brains.documents.headings.list({ ...read, limit: 2 });
    expect(first.document).toEqual(await api.brains.documents.get(read));
    expect(first.document).toMatchObject({ id: longId, path: 'long.md', title: 'long' });
    expect(first.items.map(({ text }) => text)).toEqual(['Heading 0', 'Heading 1']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const all = [];
    for await (const heading of paginate(api.brains.documents.headings.list, { ...read, limit: 2 }))
      all.push(heading.text);
    expect(all).toEqual(['Heading 0', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4']);
    expect((await api.brains.documents.headings.list(read)).nextCursor).toBeNull();
    await expect(api.brains.documents.headings.list({ ...read, limit: 101 })).rejects.toMatchObject(
      { code: 'BAD_REQUEST' },
    );

    const cursor = first.nextCursor ?? '';
    sources.set(long, `${sources.get(long)}\nA paragraph that adds no heading.\n`);
    expect(
      (await api.brains.documents.headings.list({ ...read, cursor, limit: 2 })).items.map(
        ({ text }) => text,
      ),
    ).toEqual(['Heading 2', 'Heading 3']);
    await expect(
      api.brains.documents.headings.list({ brainId: 'local', documentId: otherId, cursor }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    sources.set(long, `# Inserted\n${sources.get(long)}`);
    await expect(api.brains.documents.headings.list({ ...read, cursor })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    const documentListCursor = btoa(JSON.stringify(['aaaaaaaaaaaaaaaa', 'revision', 2]));
    for (const unissued of [
      'not-a-cursor',
      btoa('2'),
      btoa('["a","b",0]'),
      documentListCursor,
      `h1.${btoa('["a","b",0]')}`,
    ])
      await expect(
        api.brains.documents.headings.list({ ...read, cursor: unissued }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('a heading list asked for includeTotalCount counts on every page, at limits 1 and 2, the headings a full walk returns, and carries no count otherwise', async () => {
    const countedId = `${ID_STEM}aab1`;
    const source = [
      '# One',
      'A paragraph.',
      '```sh',
      '# a shell comment, not a heading',
      '```',
      '## Two',
      '### Three',
      'Closing words.',
      '',
    ].join('\n');
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: (name) => name === 'counted.md',
        readDoc: async (name) =>
          name === 'counted.md'
            ? { ok: true, content: source, docExt: '.md', lifecycle: null }
            : { ok: false, reason: 'not-found' },
      },
      registry: {
        list: () => [storedDocumentPath('counted.md')],
        idForPath: (name) => (name === 'counted.md' ? countedId : undefined),
        pathForId: (id) => (id === countedId ? storedDocumentPath('counted.md') : undefined),
        folderGraph: () => [],
        recordedTimes: () => recordedAt(['counted.md']),
      },
      authorize: GRANTED,
    });
    const api = documentsApi(handler);
    const read = { brainId: 'local', documentId: countedId };

    for (const limit of [1, 2]) {
      const texts: string[] = [];
      const counts: (number | undefined)[] = [];
      let cursor: string | undefined;
      do {
        const page = await api.brains.documents.headings.list({
          ...read,
          limit,
          includeTotalCount: true,
          ...(cursor === undefined ? {} : { cursor }),
        });
        texts.push(...page.items.map(({ text }) => text));
        counts.push(page.totalCount);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(texts, `limit ${limit}`).toEqual(['One', 'Two', 'Three']);
      expect(counts, `limit ${limit}`).toEqual(counts.map(() => 3));
    }
    for (const includeTotalCount of [undefined, false])
      expect(
        await api.brains.documents.headings.list({
          ...read,
          limit: 1,
          ...(includeTotalCount === undefined ? {} : { includeTotalCount }),
        }),
      ).not.toHaveProperty('totalCount');
  });

  test('reads report the path the catalog stores, and the other extension names no document', async () => {
    const id = `${ID_STEM}aaa8`;
    const { api } = singleDocumentFixture({
      name: storedDocumentPath('deck.mdx'),
      id,
      source: () => '# deck\n',
    });
    expect(
      await api.brains.documents.content.lookup({ brainId: 'local', path: 'deck.mdx' }),
    ).toMatchObject({ document: { id, path: 'deck.mdx' } });
    expect(await api.brains.documents.lookup({ brainId: 'local', path: 'deck.mdx' })).toMatchObject(
      { id, path: 'deck.mdx', documentType: 'markdown' },
    );
    await expect(
      api.brains.documents.lookup({ brainId: 'local', path: 'deck.md' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('reads of a text document answer its full name as its path', async () => {
    const id = `${ID_STEM}aaa4`;
    const { api } = singleDocumentFixture({
      name: storedDocumentPath('config.yaml'),
      id,
      source: () => 'a: 1\n',
    });
    const ref = { brainId: 'local', path: 'config.yaml' };
    expect(await api.brains.documents.content.lookup(ref)).toMatchObject({
      document: { id, path: 'config.yaml' },
      content: 'a: 1\n',
    });
    expect(await api.brains.documents.lookup(ref)).toMatchObject({
      id,
      path: 'config.yaml',
      documentType: 'text',
    });
  });
});

function scopedFixture(scopeOfNested: 'out-of-scope' | 'retired') {
  const exists = vi.fn((name: string) => name === 'alpha.md' || name === 'nested/secret.md');
  const readDoc = vi.fn<DocumentReadService['readDoc']>(async (name) =>
    exists(name)
      ? { ok: true, content: `# ${name}\n`, docExt: '.md', lifecycle: null }
      : { ok: false, reason: 'not-found' },
  );
  const nameOfId = (id: string | undefined) =>
    [...SCOPED_IDS].find(([, candidate]) => candidate === id)?.[0];
  const history = {
    listHistory: vi.fn<BrainVersionHistory['listHistory']>(async ({ docId }) =>
      nameOfId(docId) === undefined
        ? { entries: [], total: 0, hasMore: false, document: 'absent' }
        : { entries: [VERSION], total: 1, hasMore: false },
    ),
    readVersionContent: vi.fn<BrainVersionHistory['readVersionContent']>(
      async ({ docId, version, withEntry }) => {
        const doc = nameOfId(docId);
        return doc !== undefined
          ? {
              ok: true,
              version,
              content: `# ${doc} at ${version}\n`,
              timestamp: VERSION.endedAt,
              ...(withEntry === true ? { entry: VERSION } : {}),
            }
          : { ok: false, reason: 'not-found', document: 'absent' };
      },
    ),
  };
  const handler = createBrainDocumentsPublicApi({
    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    documents: { exists, readDoc },
    registry: {
      list: () => [storedDocumentPath('alpha.md'), storedDocumentPath('nested/secret.md')],
      idForPath: (name) => {
        const id = SCOPED_IDS.get(name);
        return id === undefined ? undefined : parseDocId(id);
      },
      pathForId: (id) => nameOfId(id),
      folderGraph: () => [],
      recordedTimes: () => recordedAt(['alpha.md', 'nested/secret.md']),
    },
    history,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    }),
    contentScopeOf: (name) => (name === 'nested/secret.md' ? scopeOfNested : 'in-scope'),
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: ORIGIN,
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { handler, api, exists, readDoc, history };
}

describe('brain documents outside the content scope', () => {
  test('every document read answers exactly as for a document that never existed', async () => {
    const { handler, exists, readDoc, history } = scopedFixture('out-of-scope');
    const answer = async (path: string) => {
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${path}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      return { status: response.status, body: await response.json() };
    };
    for (const [outside, never] of [
      [`content?path=${encodeURIComponent('nested/secret.md')}`, 'content?path=never-existed.md'],
      [`lookup?path=${encodeURIComponent('nested/secret.md')}`, 'lookup?path=never-existed.md'],
      [SECRET_ID, NEVER_EXISTED_ID],
      [`${SECRET_ID}/content`, `${NEVER_EXISTED_ID}/content`],
      [`${SECRET_ID}/headings`, `${NEVER_EXISTED_ID}/headings`],
    ] as const) {
      const outOfScope = await answer(outside);
      expect(outOfScope, outside).toEqual(await answer(never));
      expect(outOfScope.status, outside).toBe(404);
    }
    for (const route of ['versions', 'versions/v-1']) {
      const outOfScope = await answer(`${SECRET_ID}/${route}`);
      expect(outOfScope, route).toEqual(await answer(`${NEVER_EXISTED_ID}/${route}`));
      expect(outOfScope).toMatchObject({ status: 404, body: { data: { resource: 'document' } } });
    }
    expect(exists).not.toHaveBeenCalledWith('nested/secret.md');
    expect(readDoc).not.toHaveBeenCalledWith('nested/secret.md');
    expect(history.listHistory).not.toHaveBeenCalledWith(
      expect.objectContaining({ docId: SECRET_ID }),
    );
    expect(history.readVersionContent).not.toHaveBeenCalledWith(
      expect.objectContaining({ docId: SECRET_ID }),
    );
    expect(history.listHistory).toHaveBeenCalledWith(
      expect.objectContaining({ docId: NEVER_EXISTED_ID }),
    );
  });

  test('a document inside the scope still answers every read', async () => {
    const { api } = scopedFixture('out-of-scope');
    expect(await api.brains.documents.lookup({ brainId: 'local', path: 'alpha.md' })).toMatchObject(
      { id: ALPHA_ID, path: 'alpha.md' },
    );
    const ref = { brainId: 'local', documentId: ALPHA_ID };
    expect(await api.brains.documents.content.get(ref)).toMatchObject({ content: '# alpha.md\n' });
    const parents = { brainId: BRAIN_ID, documentId: ALPHA_ID };
    expect((await api.brains.documents.versions.list(ref)).items).toMatchObject([parents]);
    expect(await api.brains.documents.versions.get({ ...ref, version: 'v-1' })).toMatchObject({
      ...parents,
      version: 'v-1',
      content: '# alpha.md at v-1\n',
    });
  });

  test('every document read is unavailable while the server shuts down', async () => {
    const { handler, history } = scopedFixture('retired');
    for (const path of [
      'content?path=nested%2Fsecret.md',
      'lookup?path=nested%2Fsecret.md',
      SECRET_ID,
      `${SECRET_ID}/content`,
      `${SECRET_ID}/headings`,
      `${SECRET_ID}/versions`,
      `${SECRET_ID}/versions/v-1`,
    ]) {
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${path}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status, path).toBe(503);
    }
    expect(history.listHistory).not.toHaveBeenCalled();
    expect(history.readVersionContent).not.toHaveBeenCalled();
  });
});

describe('a version that can no longer be read', () => {
  test.each([
    ['quarantined', QUARANTINED_PAGE_DETAIL],
    ['gap', 'incomplete or damaged'],
  ] as const)('answers 410 with a message that names the %s cause', async (cause, expected) => {
    const { handler, history } = scopedFixture('out-of-scope');
    history.readVersionContent.mockResolvedValueOnce({
      ok: false,
      reason: 'version-unreadable',
      cause,
    });

    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_ID}/versions/v-1`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );

    expect(response.status).toBe(410);
    const body = await response.json();
    expect(body.code).toBe('VERSION_UNREADABLE');
    expect(body.data).toBeUndefined();
    expect(body.message).toContain('This version can no longer be read.');
    expect(body.message).toContain(expected);
  });
});

describe('document edits through the public API', () => {
  const KEY = '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11';
  const EDITED: BrainEdit = {
    answer: {
      appliedAt: '2026-10-18T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [],
      brokenLinkSuppression: null,
    },
    documentPath: storedDocumentPath('alpha.md'),
    source: '# alpha\n\nEdited.\n',
  };

  function editingFixture(
    edit: (request: BrainEditRequest) => Promise<BrainEdit>,
    authorizeContext: Record<string, unknown> = {},
    resourceAccess?: DocumentRequestAccess,
    caller: (request: Request) => Record<string, unknown> = () => ({}),
    agentPresence?: AgentPresenceWriter,
  ) {
    const requests: BrainEditRequest[] = [];
    const ids = new Map(NAME_IDS);
    const idOf = (name: DocumentPath): string => {
      const id = fixtureIdOf(name);
      ids.set(name, id);
      return id;
    };
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      ...(agentPresence === undefined ? {} : { agentPresence }),
      documents: {
        exists: (name) => ids.has(name),
        readDoc: async () => ({ ok: false, reason: 'not-found' }),
      },
      registry: {
        list: () => NAMES,
        idForPath: (name) => ids.get(name),
        pathForId: (id) => [...ids].find(([, known]) => known === id)?.[0],
        folderGraph: () => [],
        recordedTimes: () => recordedAt([...ids.keys()]),
      },
      authorize: async (request) => ({
        outcome: 'resolved',
        resourceAccess,
        context: {
          workspaceId: 'local',
          actor: { kind: 'principal', id: 'local' },
          ...authorizeContext,
        },
        ...(authorizeContext.actionAccess === undefined
          ? {}
          : { getAuthorization: brainAuthorization('editor') }),
        ...caller(request),
      }),
      application: {
        sessionManager: { linkPresence: () => {} },
        editDocumentWithSource: async (request: BrainEditRequest) => {
          requests.push(request);
          const edited = await edit(request);
          idOf(edited.documentPath);
          return edited;
        },
      } as unknown as BrainApplication,
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: ORIGIN,
      fetch: (url, init) => handler(new Request(url, asCli(init))),
    });
    return { handler, api, requests, idOf };
  }

  function kernelOver(
    live: Document,
    overrides: Partial<BrainEditingDependencies> = {},
  ): BrainEditingDependencies {
    const origin = { source: 'agent' };
    return {
      hocuspocus: {
        documents: new Map(),
        loadingDocuments: new Map(),
      } as unknown as HocuspocusServer,
      sessionManager: {
        isClosingDocument: () => false,
        adoptAgentCreates: () => {},
        withSessions: (operation: (getSession: () => Promise<unknown>) => Promise<unknown>) =>
          operation(async () => ({ dc: { document: live }, origin, agentId: 'agent-a' })),
      } as unknown as AgentSessionManager,
      documentReadService: { exists: () => true },
      docRegistry: { admittedNames: async () => ['alpha.md'], idForPath: fixtureIdOf },
      writeAdvisoryTargets: () => ({
        fileExists: null,
        folderExists: null,
        fileExcluded: null,
        imagePathExcluded: null,
        resolveWikiFile: null,
        resolveFileByBasename: null,
      }),
      createDocument: async () => ({ ok: true }),
      signal: () => {},
      writeContent: async (session, _name, _attribution, mutate, authority) => {
        assertBrainMutationAuthority(authority);
        session.dc.document.transact(() => mutate(session.dc.document), session.origin);
      },
      ...overrides,
    } as BrainEditingDependencies;
  }

  test('writing and patching an existing page keep its legacy name', async () => {
    const live = new Document('CON.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const kernel = kernelOver(live);
    const { api, idOf } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    const page = { brainId: 'local', documentId: idOf(storedDocumentPath('CON.md')) };
    const { content } = api.brains.documents;
    const answer = await content.write({ ...page, content: 'First.', mode: 'append' });
    expect(answer.document.path).toBe('CON.md');
    await content.findReplace({ ...page, find: 'First.', replace: 'Edited.' });
    await content.frontmatter.patch({ ...page, set: { title: 'Legacy' } });
    const source = live.getText('source').toString();
    expect(source).toContain('Edited.');
    expect(source).toContain('title: Legacy');
  });

  test('an in-app agent cannot create a legacy name with an explicit extension', async () => {
    const live = new Document('what?.md');
    const kernel = kernelOver(live, { documentReadService: { exists: () => false } });
    await expect(
      writeDocumentThroughEdit((request) => editBrainDocumentWithSource(kernel, request), {
        documentPath: 'what?',
        file: 'what?.md',
        markdown: '# Edited\n',
        agentId: 'agent-a',
        agentName: 'Agent A',
        clientName: 'agent-a',
        threadId: 'thread-a',
      }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { type: 'urn:openknowledge:error:invalid-request' },
    });
    expect(live.getText('source').toString()).toBe('');
  });

  test('an in-app agent write under a __template__/ name that is not a valid name is refused as an invalid request', async () => {
    const kernel = kernelOver(new Document('alpha.md'));
    await expect(
      writeDocumentThroughEdit((request) => editBrainDocument(kernel, request), {
        documentPath: '__template__/notes/../daily',
        file: 'notes/daily.md',
        markdown: '# Daily\n',
        agentId: 'agent-a',
        agentName: 'Agent A',
        clientName: 'agent-a',
        threadId: 'thread-a',
      }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { type: 'urn:openknowledge:error:invalid-request' },
    });
  });

  async function replaceAfterAnotherWriter(): Promise<Response> {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(
      live,
      '# Alpha\n\nFrom another writer.\n',
      'replace',
      undefined,
      undefined,
      undefined,
      'another-writer' as RawWriterId,
    );
    const kernel = kernelOver(live);
    const { handler } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({
          brainId: 'local',
          content: '# Replaced\n',
          mode: 'replace',
        }),
      }),
    );
    expect(live.getText('source').toString()).toBe('# Alpha\n\nFrom another writer.\n');
    return response;
  }

  test('an edit by ID whose document moved after the route found it answers a retryable 503', async () => {
    const live = new Document('alpha.md');
    const kernel = kernelOver(live, {
      documentReadService: { exists: () => false },
      docRegistry: { admittedNames: async () => [], idForPath: () => undefined },
    } as Partial<BrainEditingDependencies>);
    const { handler } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ brainId: 'local', content: '# Moved\n', mode: 'append' }),
      }),
    );
    expect(response.status).toBe(429);
    expect(live.getText('source').toString()).toBe('');
  });

  test('a replace refused for a recent writer counts one refusal per refused write', async () => {
    const before = getMetrics().concurrentOverwriteRefused;
    const first = await replaceAfterAnotherWriter();
    expect(first.status).toBe(409);
    expect(getMetrics().concurrentOverwriteRefused).toBe(before + 1);
    const second = await replaceAfterAnotherWriter();
    expect(second.status).toBe(409);
    expect(getMetrics().concurrentOverwriteRefused).toBe(before + 2);
  });

  test('a replace refused for a recent writer logs once with the public-api handler', async () => {
    const refusals: { data: unknown; message: unknown }[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: () => {},
      info: () => {},
      debug: () => {},
      warn: (data: unknown, message: unknown) => {
        if (name === 'agent-write') refusals.push({ data, message });
      },
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const first = await replaceAfterAnotherWriter();
    expect(first.status).toBe(409);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      data: { handler: 'public-api', 'doc.name': 'alpha.md' },
      message: 'concurrent replace refused before mutation',
    });
  });

  test('a replace refused for a recent writer through the MCP skills write path counts and logs one refusal under its tool', async () => {
    const refusals: unknown[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: () => {},
      info: () => {},
      debug: () => {},
      warn: (data: unknown) => {
        if (name === 'agent-write') refusals.push(data);
      },
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(
      live,
      '# Alpha\n\nFrom another writer.\n',
      'replace',
      undefined,
      undefined,
      undefined,
      'another-writer' as RawWriterId,
    );
    const kernel = kernelOver(live);
    const skillDocuments = studioSkillDocuments(
      {
        editDocument: (request: BrainEditRequest) => editBrainDocument(kernel, request),
      } as unknown as BrainApplication,
      { actor: 'agent-skills', session: 'skills-session', refusalHandler: 'skills' },
    );
    const before = getMetrics().concurrentOverwriteRefused;
    await expect(
      skillDocuments.replaceMarkdown('alpha.md', '# Replaced\n', 'Replace alpha'),
    ).rejects.toBeInstanceOf(ConcurrentOverwriteRefusedError);
    expect(getMetrics().concurrentOverwriteRefused).toBe(before + 1);
    expect(refusals).toEqual([expect.objectContaining({ handler: 'skills' })]);
    expect(live.getText('source').toString()).toBe('# Alpha\n\nFrom another writer.\n');
  });

  test.each([
    {
      caller: 'a member editor',
      reply: {
        capabilities: EVERY_DOCUMENT_ACTION_ALLOWED,
      },
      authorization: {
        documentCapabilityInputs: async (): Promise<DocumentCapabilityInputs> => ({
          kind: 'brain_role',
          role: 'editor',
          workspaceReadOnly: false,
        }),
      },
    },
    { caller: 'a local caller', reply: {}, authorization: {} },
  ])(
    'the document an edit answers tells $caller what they can do with it',
    async ({ reply, authorization }) => {
      const { api } = editingFixture(
        async () => EDITED,
        {},
        undefined,
        () => authorization,
      );

      const answer = await api.brains.documents.content.write({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        content: 'Edited.',
        mode: 'append',
        idempotencyKey: KEY,
      });

      expect(answer.document).toEqual({
        kind: 'document',
        id: ALPHA_FIXTURE_ID,
        brainId: BRAIN_ID,
        path: 'alpha.md',
        title: 'alpha',
        documentType: 'markdown',
        size: 17,
        version: expect.any(String),
        executable: false,
        createdAt: RECORDED_AT_ISO,
        updatedAt: RECORDED_AT_ISO,
        ...reply,
      });
    },
  );

  test('an edit whose caller lost access before it applied answers the refusal and leaves the content as it was', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const kernel = kernelOver(live);
    const { api } = editingFixture(
      (request) => editBrainDocumentWithSource(kernel, request),
      {},
      undefined,
      () => ({
        documentCapabilityInputs: async () => {
          throw REVOKED;
        },
      }),
    );

    await expect(
      api.brains.documents.content.write({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        content: 'Added.',
        mode: 'append',
        idempotencyKey: KEY,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'permission' } });
    expect(live.getText('source').toString()).toBe('# Alpha\n');
  });

  test('an edit whose caller loses access after it applied answers the edited document with what the caller could do before', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const kernel = kernelOver(live);
    const { api } = editingFixture(
      (request) => editBrainDocumentWithSource(kernel, request),
      {},
      undefined,
      () => ({
        documentCapabilityInputs: revokedAfterFirstAnswer({
          kind: 'brain_role',
          role: 'editor',
          workspaceReadOnly: false,
        }),
      }),
    );

    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      content: 'Added.',
      mode: 'append',
      idempotencyKey: KEY,
    });

    expect(answer.document).toMatchObject({
      id: ALPHA_FIXTURE_ID,
      capabilities: EVERY_DOCUMENT_ACTION_ALLOWED,
    });
    expect(live.getText('source').toString()).toContain('Added.');
  });

  test('an edit with nothing to report answers no warnings key', async () => {
    const { api } = editingFixture(async () => EDITED);

    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      content: 'Edited.',
      mode: 'append',
      idempotencyKey: KEY,
    });

    expect(answer.document.id).toBe(ALPHA_FIXTURE_ID);
    expect(answer.document.brainId).toBe(BRAIN_ID);
    expect(answer).not.toHaveProperty('warnings');
  });

  test('a write refused at intake answers in_conflict with why and no resolution options', async () => {
    const { handler } = editingFixture(async () => {
      throw new DocumentInConflictError({ file: 'alpha.md', intakeRefusal: 'invalid-utf8' });
    });
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ brainId: 'local', content: '# A\n', mode: 'append' }),
      }),
    );
    expect(response.status).toBe(409);
    const wire = await response.json();
    expect(wire).toMatchObject({ code: 'DOCUMENT_IN_CONFLICT' });
    expect(wire.data).toEqual({ file: 'alpha.md' });
    expect(wire.message).toMatch(/The file on disk is not valid UTF-8 text/);
  });

  test('a replace refused for a recent writer answers when to retry, the file and the advice', async () => {
    const response = await replaceAfterAnotherWriter();
    expect(response.status).toBe(409);
    expect(response.headers.get('retry-after')).toBe('3');
    const wire = await response.json();
    expect(wire).toMatchObject({ code: 'CONCURRENT_OVERWRITE_REFUSED' });
    expect(wire.data).toEqual({ file: 'alpha.md' });
    expect(wire.message).toContain(
      'Another writer changed this document recently. Wait a few seconds and retry. An append or prepend is not refused.',
    );
  });

  test.each(['shared-viewer', 'project-guard'] as const)(
    '%s prewrite refusal preserves its declared HTTP and MCP data',
    async (mode) => {
      const live = new Document('alpha.md');
      const kernel = kernelOver(live);
      const expected =
        mode === 'project-guard'
          ? { code: 'BRAIN_ACTION_SUPERSEDED', data: { permission: 'can_edit' } }
          : { code: 'INSUFFICIENT_ROLE', data: { permission: 'can_edit' } };
      const rig = editingFixture(
        (request) => editBrainDocumentWithSource(kernel, request),
        mode === 'project-guard'
          ? {
              actionAccess: {
                require: async () => ({
                  assertCurrent() {
                    throw new ORPCError(expected.code, { data: expected.data });
                  },
                }),
              },
            }
          : {},
        mode === 'project-guard'
          ? undefined
          : {
              scope: 'documents',
              grantedDocumentIds: everyDocumentGranted,
              documentAccess: {
                assertRequestCurrent() {},
                requireDocument: async (documentId, permission) => {
                  if (permission === 'can_edit')
                    throw new BrainActionDeniedError('permission', { permission });
                  return { documentId, assertCurrent() {} };
                },
              },
            },
      );
      const body = { content: 'x', mode: 'append' as const, idempotencyKey: KEY };
      const response = await rig.handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(403);
      const wire = await response.json();
      expect(wire).toMatchObject({ code: expected.code });
      expect(wire.data).toEqual(expected.data);
      try {
        await rig.api.brains.documents.content.write({
          brainId: 'local',
          documentId: ALPHA_FIXTURE_ID,
          ...body,
        });
        throw new Error('Expected a refusal');
      } catch (error) {
        expect(classifyPublicApiError(error)).toMatchObject({ defined: true });
        expect(apiCallFailed(error, false).structuredContent.error.data).toMatchObject(
          expected.data,
        );
      }
    },
  );

  test.each([
    'NOT_FOUND',
    'UNAUTHORIZED',
    'FORBIDDEN',
    'SERVICE_UNAVAILABLE',
    'deleted',
    'renamed',
  ] as const)('a spine %s before writing does not consume the idempotency key', async (code) => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    let inSpine = false;
    let refused = true;
    const kernel = kernelOver(live, {
      docRegistry: {
        idForPath: () =>
          inSpine && refused && code === 'renamed' ? 'replacement' : ALPHA_FIXTURE_ID,
      } as BrainEditingDependencies['docRegistry'],
      documentReadService: { exists: () => !(inSpine && refused && code === 'deleted') },
    });
    const rig = editingFixture(
      async (request) => {
        inSpine = true;
        try {
          return await editBrainDocumentWithSource(kernel, request);
        } finally {
          inSpine = false;
        }
      },
      {},
      {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {
            if (inSpine && refused && code !== 'deleted' && code !== 'renamed')
              throw new ORPCError(code, { data: { reason: 'superseded' } });
          },
          requireDocument: async (documentId) => {
            if (documentId !== ALPHA_FIXTURE_ID) throw new ORPCError('FORBIDDEN');
            return { documentId, assertCurrent() {} };
          },
        },
      },
    );
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      content: 'ADDED',
      mode: 'append' as const,
      idempotencyKey: KEY,
    };
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      await withApiRequestTelemetry(
        { headers: {} },
        {
          method: 'POST',
          requestId: undefined,
          routeTemplate: '/v1/*',
          url: `/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`,
          getStatus: () => 403,
        },
        async () => {
          await expect(rig.api.brains.documents.content.write(request)).rejects.toMatchObject({
            code: code === 'deleted' || code === 'renamed' ? 'NOT_FOUND' : code,
          });
        },
      );
      expect(exporter.getFinishedSpans().at(-1)?.attributes['api.document.edit.outcome']).toBe(
        'refused',
      );
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
    expect(live.getText('source').toString()).toBe('# Alpha\n');
    refused = false;
    await rig.api.brains.documents.content.write(request);
    expect(rig.requests).toHaveLength(2);
    expect(live.getText('source').toString()).toContain('ADDED');
  });

  test('document-only writes never expand sibling embeds or prepare brain-wide edits', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const prepareEdit = vi.fn(async () => {
      throw new Error('Sibling preparation must not run');
    });
    const resolveEmbed = vi.fn(() => 'SIBLING SECRET');
    const kernel = kernelOver(live, {
      docRegistry: { idForPath: () => ALPHA_FIXTURE_ID } as BrainEditingDependencies['docRegistry'],
      prepareEdit,
      resolveEmbed,
    });
    const { api } = editingFixture(
      (request) => editBrainDocumentWithSource(kernel, request),
      {},
      {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {},
          requireDocument: async (documentId) => ({ documentId, assertCurrent() {} }),
        },
      },
    );
    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      content: '![[secret-sibling]]',
      mode: 'append',
      idempotencyKey: KEY,
    });
    expect(prepareEdit).not.toHaveBeenCalled();
    expect(resolveEmbed).not.toHaveBeenCalled();
    expect(JSON.stringify(answer)).not.toContain('SIBLING SECRET');
    expect(live.getText('source').toString()).not.toContain('SIBLING SECRET');
  });

  test.each([
    { recordAgentEffects: undefined, entries: 0 },
    { recordAgentEffects: false, entries: 0 },
    { recordAgentEffects: true, entries: 1 },
  ])(
    'an agent write records $entries agent effects when recordAgentEffects is $recordAgentEffects',
    async ({ recordAgentEffects, entries }) => {
      const live = new Document('alpha.md');
      applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
      const kernel = kernelOver(
        live,
        recordAgentEffects === undefined ? {} : { recordAgentEffects },
      );
      const { api } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
      await api.brains.documents.content.write({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        content: 'Appended by the agent.',
        mode: 'append',
        idempotencyKey: KEY,
      });
      expect(live.getText('source').toString()).toContain('Appended by the agent.');
      const effects = [...live.getMap<EffectValue>('agent-effects').entries()];
      expect(effects).toHaveLength(entries);
      for (const [key, effect] of effects) {
        expect(key).toMatch(/^agent-a:[0-9a-f]{12}:\d+$/);
        expect(effect.sessionId).toBe('agent-a');
        expect(JSON.stringify(effect.delta)).toContain('Appended by the agent.');
      }
    },
  );

  test('If-Match checks the live source and never overrides a body condition', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const before = live.getText('source').toString();
    const tag = documentEtag(ALPHA_FIXTURE_ID, before);
    const kernel = kernelOver(live);
    const { handler } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    const edit = (action: string, body: object, condition: string) =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/${action}`, {
          method: 'POST',
          headers: {
            'openknowledge-connection-type': 'cli',
            'content-type': 'application/json',
            'if-match': condition,
          },
          body: JSON.stringify(body),
        }),
      );
    const write = (condition: string, ifMatch?: string, idempotencyKey?: string) =>
      edit('write', { content: 'Appended.', mode: 'append', ifMatch, idempotencyKey }, condition);

    for (const response of [
      await edit('find-replace', { find: 'Alpha', replace: 'Beta' }, '"old"'),
      await edit('frontmatter/patch', { set: { title: 'Beta' } }, '"old"'),
      await write('"old"'),
      await write(`W/${tag}`, tag),
      await write('*', '"old"'),
    ]) {
      expect(response.status).toBe(412);
      expect(await response.json()).toMatchObject({
        code: 'PRECONDITION_FAILED',
        data: { etag: tag },
      });
    }
    expect(live.getText('source').toString()).toBe(before);
    const matching = `"old", ${tag}`;
    expect((await write(matching, undefined, KEY)).status).toBe(200);
    const after = live.getText('source').toString();
    expect(after).toContain('Appended.');
    expect((await write(matching, undefined, KEY)).status).toBe(200);
    expect((await write('*', undefined, KEY)).status).toBe(409);
    expect((await write(tag)).status).toBe(412);
    expect(live.getText('source').toString()).toBe(after);
  });

  test('only a write with the current version changes the document and records an effect', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const before = live.getText('source').toString();
    const read = documentEtag(ALPHA_FIXTURE_ID, before);
    const kernel = kernelOver(live, { recordAgentEffects: true });
    const { handler, requests } = editingFixture((request) =>
      editBrainDocumentWithSource(kernel, request),
    );
    const write = (ifMatch: string) =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({
            content: 'Appended.',
            mode: 'append',
            idempotencyKey: KEY,
            ifMatch,
          }),
        }),
      );

    const unquoted = await write(read.slice(1, -1));
    expect(unquoted.status).toBe(400);
    expect(await unquoted.json()).toMatchObject({
      code: 'BAD_REQUEST',
      data: {
        issues: [
          expect.objectContaining({
            path: ['ifMatch'],
            message: expect.stringContaining('double quotes included'),
          }),
        ],
      },
    });
    expect(requests).toHaveLength(0);
    expect(live.getText('source').toString()).toBe(before);

    const stale = await write('"revision-7"');
    expect(stale.status).toBe(412);
    expect(await stale.json()).toMatchObject({
      code: 'PRECONDITION_FAILED',
      data: { etag: read },
    });
    expect(live.getText('source').toString()).toBe(before);

    const asRead = await write(read);
    expect(asRead.status).toBe(200);
    expect(live.getText('source').toString()).toContain('Appended.');
    const effects = [...live.getMap<EffectValue>('agent-effects').values()];
    expect(effects).toHaveLength(1);
    expect(JSON.stringify(effects[0].delta)).toContain('Appended.');
  });

  test('an agent frontmatter patch records no agent effects even when recordAgentEffects is true', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    const kernel = kernelOver(live, { recordAgentEffects: true });
    const { api } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    await api.brains.documents.content.frontmatter.patch({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      set: { title: 'Alpha' },
    });
    expect(live.getText('source').toString()).toContain('title: Alpha');
    expect(live.getMap('agent-effects').size).toBe(0);
  });

  function pageWithFrontmatter(source: string) {
    const live = new Document('alpha.md');
    live.getText('source').insert(0, source);
    const kernel = kernelOver(live);
    const { api } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    const findReplace = (request: { find: string; replace: string; occurrence?: number }) =>
      api.brains.documents.content.findReplace({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        ...request,
        ...(request.occurrence === undefined
          ? {}
          : { ifMatch: documentEtag(ALPHA_FIXTURE_ID, source) }),
      });
    return { live, findReplace };
  }

  test('a find that matches only inside the frontmatter is refused as a frontmatter edit, not as missing text', async () => {
    const source = '---\ntitle: Draft roadmap\n---\n# Roadmap\n\nShip it.\n';
    const { live, findReplace } = pageWithFrontmatter(source);
    await expect(findReplace({ find: 'Draft', replace: 'Final' })).rejects.toMatchObject({
      code: 'FRONTMATTER_EDIT_NOT_SUPPORTED',
    });
    await expect(
      findReplace({ find: 'Draft', replace: 'Final', occurrence: 1 }),
    ).rejects.toMatchObject({
      code: 'FRONTMATTER_EDIT_NOT_SUPPORTED',
    });
    expect(live.getText('source').toString()).toBe(source);
  });

  test('a find unique in the body replaces the body match even when the frontmatter holds it too', async () => {
    const { live, findReplace } = pageWithFrontmatter(
      '---\ntitle: Roadmap\nsummary: Roadmap for Q3\n---\n# Roadmap\n\nShip it.\n',
    );
    await findReplace({ find: 'Roadmap', replace: 'Plan' });
    expect(live.getText('source').toString()).toBe(
      '---\ntitle: Roadmap\nsummary: Roadmap for Q3\n---\n# Plan\n\nShip it.\n',
    );
  });

  test('occurrence counts matches in the body only', async () => {
    const { live, findReplace } = pageWithFrontmatter(
      '---\ntitle: item\n---\nitem one\n\nitem two\n',
    );
    await findReplace({ find: 'item', replace: 'entry', occurrence: 2 });
    expect(live.getText('source').toString()).toBe(
      '---\ntitle: item\n---\nitem one\n\nentry two\n',
    );
  });

  test('a frontmatter patch on a code file is refused and leaves its bytes unchanged', async () => {
    const live = new Document('config.json');
    live.getText('source').insert(0, '{"a":1}\n');
    const kernel = kernelOver(live);
    const { api, idOf } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));

    await expect(
      api.brains.documents.content.frontmatter.patch({
        brainId: 'local',
        documentId: idOf(storedDocumentPath('config.json')),
        set: { title: 'x' },
      }),
    ).rejects.toMatchObject({
      code: 'FRONTMATTER_EDIT_NOT_SUPPORTED',
      message:
        'A code, config, text or diagram file has no frontmatter; change it with find and replace.',
    });
    expect(live.getText('source').toString()).toBe('{"a":1}\n');
  });

  test('the persistence authority rejects a path rebound after admission', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    let id = ALPHA_FIXTURE_ID;
    const persisted = vi.fn();
    const kernel = kernelOver(live, {
      docRegistry: { idForPath: () => id } as BrainEditingDependencies['docRegistry'],
      writeContent: async (_session, _name, _attribution, _mutate, authority) => {
        id = 'other-file';
        assertBrainMutationAuthority(authority);
        persisted();
      },
    });
    const { api } = editingFixture(
      (request) => editBrainDocumentWithSource(kernel, request),
      {},
      {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {},
          requireDocument: async (documentId) => ({ documentId, assertCurrent() {} }),
        },
      },
    );
    await expect(
      api.brains.documents.content.write({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        content: 'should not persist',
        mode: 'append',
        idempotencyKey: KEY,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(persisted).not.toHaveBeenCalled();
    expect(live.getText('source').toString()).toBe('# Alpha\n');
  });

  test('a Brain Viewer file grant never authorizes recreation after the file disappears', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n', 'replace');
    let exists = true;
    let acquisitions = 0;
    const createDocumentWithContent = vi.fn();
    const kernel = kernelOver(live, {
      documentReadService: { exists: () => exists },
      docRegistry: {
        admittedNames: async () => [],
        idForPath: () => ALPHA_FIXTURE_ID,
      } as BrainEditingDependencies['docRegistry'],
      createDocumentWithContent,
    });
    const { api } = editingFixture(
      (request) => editBrainDocumentWithSource(kernel, request),
      {
        actionAccess: {
          require: async () => {
            throw new ORPCError('FORBIDDEN');
          },
        },
      },
      {
        scope: 'project',
        documentAccess: {
          assertRequestCurrent() {},
          requireDocument: async (documentId) => {
            if (++acquisitions === 2) exists = false;
            return { documentId, assertCurrent() {} };
          },
        },
      },
    );
    await expect(
      api.brains.documents.content.write({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        content: 'new',
        mode: 'append',
        idempotencyKey: KEY,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(acquisitions).toBe(2);
    expect(createDocumentWithContent).not.toHaveBeenCalled();
  });

  test.each([
    { scope: 'project' as const, brokenLinks: [expect.objectContaining({ href: './missing.md' })] },
    { scope: 'documents' as const, brokenLinks: [] },
  ])(
    'a $scope-scoped edit answers its broken links, checked against the brain inventory only for the brain',
    async ({ scope, brokenLinks }) => {
      const live = new Document('alpha.md');
      applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
      const admittedNames = vi.fn(async () => ['alpha.md', 'secret-sibling.md']);
      const kernel = kernelOver(live, {
        docRegistry: {
          admittedNames,
          idForPath: () => ALPHA_FIXTURE_ID,
        } as BrainEditingDependencies['docRegistry'],
        writeAdvisoryTargets: () => ({
          fileExists: () => false,
          folderExists: () => false,
          fileExcluded: () => false,
          imagePathExcluded: null,
          resolveWikiFile: null,
          resolveFileByBasename: null,
        }),
      });
      const { api } = editingFixture(
        (request) => editBrainDocumentWithSource(kernel, request),
        {},
        {
          scope,
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            assertRequestCurrent() {},
            requireDocument: async (documentId: string) => ({ documentId, assertCurrent() {} }),
          },
        },
      );
      const answer = await api.brains.documents.content.findReplace({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        find: 'First.',
        replace: 'Edited, see [sibling](./secret-sibling.md) and [missing](./missing.md).',
        idempotencyKey: KEY,
      });
      expect(answer.brokenLinks).toEqual(brokenLinks);
      if (scope === 'documents') expect(admittedNames).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['log.md', [], { reason: 'reserved-log-policy', count: 1 }],
    ['alpha.md', [{ href: 'gone.md', reason: 'no_such_document' }], null],
  ] as const)(
    '%s answers patch and frontmatter patch with its own broken-link projection',
    async (documentPath, brokenLinks, suppression) => {
      const live = new Document(documentPath);
      applyAgentMarkdownWrite(live, '# Log\n\nFirst [old](gone.md).\n', 'replace');
      const kernel = kernelOver(live, {
        docRegistry: {
          admittedNames: async () => ['alpha.md', 'log.md'],
          idForPath: fixtureIdOf,
        } as BrainEditingDependencies['docRegistry'],
        writeAdvisoryTargets: () => ({
          fileExists: () => false,
          folderExists: () => false,
          fileExcluded: () => false,
          imagePathExcluded: () => false,
          resolveWikiFile: null,
          resolveFileByBasename: null,
        }),
      });
      const { api, idOf } = editingFixture((request) =>
        editBrainDocumentWithSource(kernel, request),
      );
      const documentId = idOf(storedDocumentPath(documentPath));
      const answers = [
        await api.brains.documents.content.findReplace({
          brainId: 'local',
          documentId,
          find: 'First',
          replace: 'Edited',
          idempotencyKey: randomUUID(),
        }),
        await api.brains.documents.content.frontmatter.patch({
          brainId: 'local',
          documentId,
          set: { title: 'Log' },
          idempotencyKey: randomUUID(),
        }),
      ];
      for (const answer of answers) {
        expect(answer.brokenLinks).toMatchObject(brokenLinks);
        expect(answer.brokenLinks).toHaveLength(brokenLinks.length);
        expect(answer.brokenLinkSuppression).toEqual(suppression);
      }
    },
  );

  test.each(['project', 'documents'] as const)(
    'a document receipt with %s access authorizes edits and loses replay access on revocation',
    async (scope) => {
      const live = new Document('alpha.md');
      applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
      let current = true;
      const documentAccess = {
        assertRequestCurrent() {},
        requireDocument: vi.fn(async (documentId: string) => {
          if (!current) throw new ORPCError('FORBIDDEN');
          return {
            documentId,
            assertCurrent() {
              if (!current) throw new ORPCError('FORBIDDEN');
            },
          };
        }),
      };
      const admittedNames = vi.fn(async () => ['alpha.md', 'secret-sibling.md']);
      const kernel = kernelOver(live, {
        docRegistry: {
          admittedNames,
          idForPath: () => ALPHA_FIXTURE_ID,
        } as BrainEditingDependencies['docRegistry'],
      });
      const brainRequire = vi.fn(async () => {
        throw new ORPCError('FORBIDDEN');
      });
      const { api, requests } = editingFixture(
        (request) => editBrainDocumentWithSource(kernel, request),
        { actionAccess: { require: brainRequire } },
        { scope, documentAccess, grantedDocumentIds: everyDocumentGranted },
      );
      const request = {
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        find: 'First.',
        replace: 'Edited.',
        idempotencyKey: KEY,
      };
      const answer = await api.brains.documents.content.findReplace(request);
      if (scope === 'documents')
        expect(answer).toMatchObject({
          document: { id: ALPHA_FIXTURE_ID, path: 'alpha.md' },
          brokenLinks: [],
        });
      expect(live.getText('source').toString()).toBe('# Alpha\n\nEdited.\n');
      if (scope === 'documents') expect(brainRequire).not.toHaveBeenCalled();
      else expect(brainRequire).toHaveBeenCalledWith('can_edit');
      if (scope === 'project') {
        expect(
          await api.brains.documents.lookup({ brainId: 'local', path: 'notes/two.md' }),
        ).toMatchObject({ path: 'notes/two.md' });
      }
      if (scope === 'documents') expect(admittedNames).not.toHaveBeenCalled();
      else expect(admittedNames).toHaveBeenCalled();
      expect(documentAccess.requireDocument).toHaveBeenCalledWith(ALPHA_FIXTURE_ID, 'can_edit');
      current = false;
      await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(requests).toHaveLength(1);
    },
  );

  test('revocation after writing withholds the answer and reports the committed edit', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
    let current = true;
    const kernel = kernelOver(live, {
      docRegistry: {
        admittedNames: async () => [],
        idForPath: () => ALPHA_FIXTURE_ID,
      } as BrainEditingDependencies['docRegistry'],
      onWritten: () => {
        current = false;
      },
    });
    const assertCurrent = () => {
      if (!current) throw new ORPCError('FORBIDDEN');
    };
    const { api, requests } = editingFixture(
      (request) => editBrainDocumentWithSource(kernel, request),
      {},
      {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {},
          requireDocument: async (documentId) => {
            assertCurrent();
            return { documentId, assertCurrent };
          },
        },
      },
    );
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'First.',
      replace: 'Edited.',
      idempotencyKey: KEY,
    };
    await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: true },
    });
    expect(live.getText('source').toString()).toBe('# Alpha\n\nEdited.\n');
    await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(requests).toHaveLength(1);
  });

  test('a keyed edit that fails after it saved answers committed and replays the failure to a retry', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
    const kernel = kernelOver(live, {
      onWritten: (source) => {
        z.literal('# Alpha').parse(source);
      },
    });
    const { api, requests } = editingFixture((request) =>
      editBrainDocumentWithSource(kernel, request),
    );
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'First.',
      replace: 'First, edited.',
      idempotencyKey: KEY,
    };
    const saved = { code: 'STORAGE_ERROR', data: { committed: true } };
    await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject(saved);
    await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject(saved);
    expect(requests).toHaveLength(1);
    expect(live.getText('source').toString()).toBe('# Alpha\n\nFirst, edited.\n');
  });

  test('a keyed edit refused for brain access before it changed anything applies once a retry is let through', async () => {
    let refused = false;
    const { api, requests } = editingFixture(async () => {
      if (refused) return EDITED;
      refused = true;
      throw new ORPCError('INSUFFICIENT_ROLE', {
        message: 'This action requires can_edit.',
        data: { permission: 'can_edit' },
      });
    });
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'a',
      replace: 'b',
      idempotencyKey: KEY,
    };
    await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject({
      code: 'INSUFFICIENT_ROLE',
      data: { permission: 'can_edit' },
    });
    expect(await api.brains.documents.content.findReplace(request)).toMatchObject({
      document: { path: 'alpha.md' },
    });
    expect(requests).toHaveLength(2);
  });

  test('a FORBIDDEN access refusal is answered without its data and logged', async () => {
    const warnings: unknown[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: () => {},
      info: () => {},
      debug: () => {},
      warn: (data, message) => {
        if (name === 'public-api.document-edits') warnings.push({ data, message });
      },
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const { api } = editingFixture(async () => {
      throw new ORPCError('FORBIDDEN', {
        message: 'This action requires can_edit.',
        data: { reason: 'permission', permission: 'can_edit', retryable: false, scope: 'project' },
      });
    });
    const refused = await api.brains.documents.content
      .findReplace({ brainId: 'local', documentId: ALPHA_FIXTURE_ID, find: 'a', replace: 'b' })
      .catch((error) => error);
    expect(refused).toMatchObject({ code: 'FORBIDDEN', message: 'This action requires can_edit.' });
    expect(refused.data).toEqual({ type: 'urn:openknowledge:error:forbidden' });
    expect(warnings).toEqual([
      { data: { code: 'FORBIDDEN' }, message: 'Dropped data from a project access refusal.' },
    ]);
  });

  function refusingFirstSession(live: Document, refusal: () => Error) {
    let refused = false;
    return {
      isClosingDocument: () => false,
      adoptAgentCreates: () => {},
      withSessions: (operation: (getSession: () => Promise<unknown>) => Promise<unknown>) =>
        operation(async () => {
          if (!refused) {
            refused = true;
            throw refusal();
          }
          return { dc: { document: live }, origin: { source: 'agent' }, agentId: 'agent-a' };
        }),
    } as unknown as AgentSessionManager;
  }

  test.each([
    [
      'too many agent sessions',
      () => new AgentSessionCapacityError(256),
      { code: 'TOO_MANY_AGENT_SESSIONS', data: { committed: false } },
    ],
    [
      'a document being renamed or deleted',
      () => new DocumentClosingError('alpha.md'),
      { code: 'BRAIN_BUSY' },
    ],
    ['too many open documents', () => new ResidentLimitError(), { code: 'BRAIN_BUSY' }],
  ])(
    'a keyed edit refused for %s before it wrote anything applies once a retry is let through',
    async (_, refusal, answered) => {
      const live = new Document('alpha.md');
      applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
      const kernel = kernelOver(live, { sessionManager: refusingFirstSession(live, refusal) });
      const { api, requests } = editingFixture((request) =>
        editBrainDocumentWithSource(kernel, request),
      );
      const request = {
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        find: 'First.',
        replace: 'First, edited.',
        idempotencyKey: KEY,
      };
      await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject(
        answered,
      );
      expect(await api.brains.documents.content.findReplace(request)).toMatchObject({
        document: { path: 'alpha.md' },
      });
      expect(requests).toHaveLength(2);
      expect(live.getText('source').toString()).toBe('# Alpha\n\nFirst, edited.\n');
    },
  );

  test('a keyed edit to a cold document refused for a full session table applies once a slot frees', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
    const { sessionManager } = kernelOver(live);
    let reservations = 0;
    const kernel = kernelOver(live, {
      workBudget: new BrainWorkBudget(),
      sessionManager: {
        ...sessionManager,
        sessionLimit: 256,
        reserveSlot: () => (reservations++ === 0 ? undefined : () => {}),
        evictIdleUntil: async (reserved: () => boolean) => reserved(),
      } as unknown as AgentSessionManager,
    });
    const { api, requests } = editingFixture((request) =>
      editBrainDocumentWithSource(kernel, request),
    );
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'First.',
      replace: 'First, edited.',
      idempotencyKey: KEY,
    };
    await expect(api.brains.documents.content.findReplace(request)).rejects.toMatchObject({
      code: 'TOO_MANY_AGENT_SESSIONS',
      data: { committed: false },
    });
    expect(reservations).toBe(1);
    expect(await api.brains.documents.content.findReplace(request)).toMatchObject({
      document: { path: 'alpha.md' },
    });
    expect(requests).toHaveLength(2);
    expect(live.getText('source').toString()).toBe('# Alpha\n\nFirst, edited.\n');
  });

  test('an edit to a document the store no longer admits is refused as busy before it changes anything', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
    const consulted: string[] = [];
    const kernel = kernelOver(live, {
      admitsWrite: (document, name) => {
        consulted.push(name);
        return document !== live;
      },
    });
    const { api } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));

    await expect(
      api.brains.documents.content.write({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        content: 'Second.',
        mode: 'append',
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'BRAIN_BUSY' });
    expect(consulted).toEqual(['alpha.md']);
    expect(live.getText('source').toString()).toBe('# Alpha\n\nFirst.\n');
  });

  function createFixture(
    options: {
      readonly advise?: (
        name: string,
        source: string,
      ) => ReturnType<BrainApplication['writeAdvice']>;
      readonly uploadFile?: BrainDocumentsPublicApiOptions['uploadFile'];
      readonly answerUploadRequest?: BrainDocumentsPublicApiOptions['answerUploadRequest'];
      readonly pageGrowthLimit?: number;
      readonly maxDocBytes?: number;
      readonly beforeCreate?: () => void;
      readonly documentCapabilityInputs?: () => Promise<DocumentCapabilityInputs>;
    } = {},
  ) {
    const ids = new Map<DocumentPath, string>();
    const created: { path: DocumentPath; source: string }[] = [];
    const create = async (path: DocumentPath, _by: unknown, source = '') => {
      options.beforeCreate?.();
      const bytes = new TextEncoder().encode(source).byteLength;
      if (options.maxDocBytes !== undefined && bytes > options.maxDocBytes)
        throw new AgentWriteRefusedError('document-too-large', 'too large', {
          bytes,
          limit: options.maxDocBytes,
        });
      created.push({ path, source });
      const id = `${ID_STEM}c${String(ids.size).padStart(3, '0')}`;
      ids.set(path, id);
      return { ok: true, path, id };
    };
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: (name) => ids.has(name),
        readDoc: async () => ({ ok: false, reason: 'not-found' }),
      },
      registry: {
        list: () => [...ids.keys()],
        idForPath: (name) => ids.get(name),
        pathForId: (id) => [...ids].find(([, known]) => known === id)?.[0],
        folderGraph: () => [],
        recordedTimes: () => recordedAt([...ids.keys()]),
      },
      ...(options.uploadFile === undefined ? {} : { uploadFile: options.uploadFile }),
      ...(options.answerUploadRequest === undefined
        ? {}
        : { answerUploadRequest: options.answerUploadRequest }),
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
        ...(options.documentCapabilityInputs === undefined
          ? {}
          : { documentCapabilityInputs: options.documentCapabilityInputs }),
      }),
      application: {
        docRegistry: {},
        ...(options.pageGrowthLimit === undefined
          ? {}
          : { pageGrowthLimit: options.pageGrowthLimit }),
        createDocument: create,
        createDocumentWithContent: create,
        writeAdvice: async (name: string, _summary: unknown, source: string) =>
          options.advise?.(name, source) ?? {
            appliedAt: '2026-12-09T00:00:00.000Z',
            summary: { value: 'Started the plan', truncatedFrom: null, hint: null },
            warnings: [],
            brokenLinks: [
              { href: 'missing.md', resolvedTo: 'missing', reason: 'no_such_document' },
            ],
            brokenLinkSuppression: null,
            detail: null,
          },
      } as unknown as BrainApplication,
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: ORIGIN,
      fetch: (url, init) => handler(new Request(url, asCli(init))),
    });
    const createRaw = async (body: object) => {
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/documents`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    return { api, created, ids, createRaw };
  }

  test('creation requires content and accepts an explicitly empty document', async () => {
    const { createRaw, created } = createFixture();
    expect((await createRaw({ path: 'blank.md' })).status).toBe(400);
    expect(created).toEqual([]);
    expect((await createRaw({ path: 'blank.md', content: '' })).status).toBe(201);
    expect(created).toEqual([{ path: 'blank.md', source: '' }]);
  });

  test('a keyed file import replays the original document and status without another write', async () => {
    const { api, created } = createFixture();
    const request = {
      brainId: 'local',
      path: 'notes/plan.md',
      base64: btoa('# Plan\n'),
      idempotencyKey: 'bbcfb432-7e57-40de-b4f6-6fc10fc979c2',
    };
    const first = await api.brains.files.import(request);
    expect(first).toMatchObject({
      status: 201,
      body: { kind: 'document', path: 'notes/plan.md', size: 7 },
    });
    expect(first.body).not.toHaveProperty('deduped');
    expect(first.body).not.toHaveProperty('capabilities');
    expect(await api.brains.files.import(request)).toEqual(first);
    await expect(
      api.brains.files.import({ ...request, base64: btoa('other') }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(created).toHaveLength(1);
  });

  test('a file import keeps the bytes of padded base64 whose unused trailing bits are set', async () => {
    const { api, created } = createFixture();
    expect(
      await api.brains.files.import({
        brainId: 'local',
        path: 'notes/plan.md',
        base64: 'IyBQbGFuCh==',
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ status: 201, body: { kind: 'document', path: 'notes/plan.md', size: 7 } });
    expect(created).toEqual([{ path: 'notes/plan.md', source: '# Plan\n' }]);
  });

  test('a lost reused asset without a receipt leaves the key available for another import', async () => {
    const { api } = createFixture({
      uploadFile: async () => ({
        kind: 'uploaded',
        asset: uploadedAsset({ id: 'missing', path: 'raw.md' }),
        deduped: true,
      }),
    });
    const request = {
      brainId: 'local',
      path: 'raw.md',
      base64: btoa('\xff'),
      idempotencyKey: randomUUID(),
    };
    await expect(api.brains.files.import(request)).rejects.toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: false },
    });
    expect(await api.brains.files.import({ ...request, base64: btoa('Page') })).toMatchObject({
      status: 201,
      body: { path: 'raw.md' },
    });
  });

  test('a Cloud document import returns the same permissions as a read', async () => {
    const { api } = createFixture({
      documentCapabilityInputs: async () => ({
        kind: 'brain_role',
        role: 'editor',
        workspaceReadOnly: false,
      }),
    });
    const { body } = await api.brains.files.import({
      brainId: BRAIN_ID,
      path: 'notes/plan.md',
      base64: btoa('Plan'),
    });
    expect(body).toMatchObject({ kind: 'document', capabilities: EVERY_DOCUMENT_ACTION_ALLOWED });
  });

  test('an import follows the created ID when its original path is replaced during the receipt', async () => {
    const { api, ids } = createFixture({
      answerUploadRequest: async () => {
        const id = ids.get(storedDocumentPath('notes/plan.md'));
        if (id === undefined) throw new Error('The imported page was never created');
        ids.set(storedDocumentPath('notes/moved.md'), id);
        ids.set(storedDocumentPath('notes/plan.md'), ONE_ID);
        return undefined;
      },
    });
    const request = {
      brainId: 'local',
      path: 'notes/plan.md',
      base64: btoa('# Plan\n'),
      uploadRequestId: randomUUID(),
      idempotencyKey: randomUUID(),
    };
    const answer = await api.brains.files.import(request);
    expect(ids.get(storedDocumentPath('notes/plan.md'))).toBe(ONE_ID);
    expect(answer).toMatchObject({
      status: 201,
      body: { id: ids.get(storedDocumentPath('notes/moved.md')), path: 'notes/moved.md', size: 7 },
    });
    expect(await api.brains.files.import(request)).toEqual(answer);
  });

  test.each(['refused', 'threw'])(
    'a receipt that %s after import replays a committed failure',
    async (failure) => {
      const { api, created } = createFixture({
        answerUploadRequest: async () => {
          if (failure === 'threw') throw new Error('receipt storage failed');
          return { kind: 'refused', type: 'urn:openknowledge:error:upload-not-found' };
        },
      });
      const request = {
        brainId: 'local',
        path: 'notes/plan.md',
        base64: btoa('Plan'),
        uploadRequestId: randomUUID(),
        idempotencyKey: randomUUID(),
      };
      const saved = {
        code: 'STORAGE_ERROR',
        message: expect.stringContaining('The document was created'),
        data: { committed: true },
      };
      await expect(api.brains.files.import(request)).rejects.toMatchObject(saved);
      await expect(api.brains.files.import(request)).rejects.toMatchObject(saved);
      expect(created).toEqual([{ path: 'notes/plan.md', source: 'Plan' }]);
    },
  );

  test.each(['asset', 'page'])(
    'a storage refusal on an imported %s frees the key for a retry',
    async (kind) => {
      let full = true;
      const { api, created } = createFixture({
        beforeCreate: () => {
          if (full) throw new AgentWriteRefusedError('storage-limit-reached', 'Storage is full');
        },
        uploadFile: async () => ({
          kind: 'refused',
          type: 'urn:openknowledge:error:storage-quota-exceeded',
        }),
      });
      const request = {
        brainId: 'local',
        path: 'notes/plan.md',
        base64: kind === 'asset' ? btoa('\xff') : btoa('Plan'),
        idempotencyKey: randomUUID(),
      };
      await expect.soft(api.brains.files.import(request)).rejects.toMatchObject({
        code: kind === 'asset' ? 'STORAGE_FULL' : 'STORAGE_LIMIT_REACHED',
        data: { committed: false },
      });
      expect(created).toEqual([]);
      full = false;
      expect(await api.brains.files.import({ ...request, base64: btoa('Plan') })).toMatchObject({
        status: 201,
        body: { kind: 'document', path: 'notes/plan.md' },
      });
      expect(created).toHaveLength(1);
    },
  );

  test('a create whose caller lost access before it applied answers the refusal and creates nothing', async () => {
    const { api, created, ids } = createFixture({
      documentCapabilityInputs: async () => {
        throw REVOKED;
      },
    });

    await expect(
      api.brains.documents.create({ brainId: 'local', path: 'notes/plan.md', content: '# Plan\n' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', data: { reason: 'permission' } });
    expect(created).toEqual([]);
    expect(ids.has(storedDocumentPath('notes/plan.md'))).toBe(false);
  });

  test('a create whose caller loses access after it applied answers the new document with what the caller could do before', async () => {
    const { api, created, ids } = createFixture({
      documentCapabilityInputs: revokedAfterFirstAnswer({
        kind: 'brain_role',
        role: 'editor',
        workspaceReadOnly: false,
      }),
    });

    const answer = await api.brains.documents.create({
      brainId: 'local',
      path: 'notes/plan.md',
      content: '# Plan\n',
    });

    expect(created).toEqual([{ path: 'notes/plan.md', source: '# Plan\n' }]);
    expect(answer.document).toMatchObject({
      id: ids.get(storedDocumentPath('notes/plan.md')),
      capabilities: EVERY_DOCUMENT_ACTION_ALLOWED,
    });
  });

  test('a create answers the new document, the etag of its content and the write advice', async () => {
    const { api, created, ids } = createFixture();
    const answer = await api.brains.documents.create({
      brainId: 'local',
      path: 'notes/plan.md',
      content: '# Plan\n\nSee [missing](missing.md).\n',
      summary: 'Started the plan',
    });
    expect(created).toEqual([
      { path: 'notes/plan.md', source: '# Plan\n\nSee [missing](missing.md).\n' },
    ]);
    const id = ids.get(storedDocumentPath('notes/plan.md'));
    expect(answer).toEqual({
      document: expect.objectContaining({
        kind: 'document',
        id,
        brainId: BRAIN_ID,
        path: 'notes/plan.md',
        size: '# Plan\n\nSee [missing](missing.md).\n'.length,
      }),
      etag: documentEtag(String(id), '# Plan\n\nSee [missing](missing.md).\n'),
      summary: { value: 'Started the plan', truncatedFrom: null, hint: null },
      brokenLinks: [{ href: 'missing.md', resolvedTo: 'missing', reason: 'no_such_document' }],
      brokenLinkSuppression: null,
      hints: [],
    });
  });

  test('a keyed create whose advice fails after the document was made answers committed and replays without creating again', async () => {
    const { api, created } = createFixture({
      advise: () => Promise.reject(new Error('the link index is gone')),
    });
    const request = {
      brainId: 'local',
      path: 'fresh.md',
      content: '# Fresh\n',
      idempotencyKey: KEY,
    };
    const saved = { code: 'STORAGE_ERROR', data: { committed: true } };
    await expect(api.brains.documents.create(request)).rejects.toMatchObject(saved);
    await expect(api.brains.documents.create(request)).rejects.toMatchObject(saved);
    expect(created.map(({ path }) => path)).toEqual(['fresh.md']);
  });

  test.each([
    ['the page size limit', { pageGrowthLimit: 64 }, 64],
    ['the host document size limit', { maxDocBytes: 80 }, 80],
  ])(
    'a create of a page over %s answers 413 with the size sent and the limit, and creates nothing',
    async (_, limits, maxBytes) => {
      const { createRaw, created } = createFixture(limits);
      const content = `# Big\n\n${'b'.repeat(200)}\n`;
      const refused = await createRaw({ path: 'notes/big.md', content });
      expect(refused.status).toBe(413);
      expect(refused.body).toMatchObject({
        code: 'PAYLOAD_TOO_LARGE',
        data: {
          type: 'urn:openknowledge:error:payload-too-large',
          bytes: content.length,
          maxBytes,
        },
      });
      expect(created).toEqual([]);
    },
  );

  test('a create refused as too large frees its idempotency key for a smaller retry', async () => {
    const { createRaw, created } = createFixture({ pageGrowthLimit: 64 });
    const key = randomUUID();
    const refused = await createRaw({
      path: 'notes/big.md',
      content: `# Big\n\n${'b'.repeat(200)}\n`,
      idempotencyKey: key,
    });
    expect(refused.status).toBe(413);
    expect(refused.body).toMatchObject({ data: { committed: false } });
    const retried = await createRaw({
      path: 'notes/big.md',
      content: '# Big\n',
      idempotencyKey: key,
    });
    expect(retried.status).toBe(201);
    expect(created).toEqual([{ path: 'notes/big.md', source: '# Big\n' }]);
  });

  test('a create of a text path the brain keeps as a read-only file for another reason is refused as an invalid request', async () => {
    const uploadFile = vi.fn();
    const { createRaw, created } = createFixture({ uploadFile });
    const refused = await createRaw({ path: '.git/config.yaml', content: 'a: b\n' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      code: 'BAD_REQUEST',
      data: { type: 'urn:openknowledge:error:invalid-request' },
    });
    expect(created).toEqual([]);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('a create of a path whose file type is not a document is refused with its type and creates nothing', async () => {
    const uploadFile = vi.fn();
    const { createRaw, created } = createFixture({ uploadFile });
    const refused = await createRaw({ path: 'assets/logo.xyz', content: 'x' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      code: 'DOCUMENT_TYPE_UNSUPPORTED',
    });
    expect(created).toEqual([]);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('a create of a path whose file type is not a document is refused on a host with no upload service and creates nothing', async () => {
    const { createRaw, created } = createFixture();
    const refused = await createRaw({ path: 'assets/logo.svg', content: '<svg/>\n' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'DOCUMENT_TYPE_UNSUPPORTED' });
    expect(refused.body.message).toMatch(/On Cloud, use brains_uploads_create.*folder/);
    expect(created).toEqual([]);
  });

  test('a create of text over the editing limit answers 413 with the size sent and the limit, and creates nothing', async () => {
    const uploadFile = vi.fn();
    const { createRaw, created } = createFixture({ uploadFile });
    const content = 'a: b\n'.repeat(130_000);
    const refused = await createRaw({ path: 'config/big.yaml', content });
    expect(refused.status).toBe(413);
    expect(refused.body).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      data: {
        type: 'urn:openknowledge:error:payload-too-large',
        bytes: content.length,
        maxBytes: DOCUMENT_OPEN_BYTE_LIMIT,
      },
    });
    expect(refused.body.message).toContain(`${DOCUMENT_OPEN_BYTE_LIMIT}-byte limit`);
    expect(refused.body.message).toMatch(/On Cloud, use brains_uploads_create.*folder/);
    expect(created).toEqual([]);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('a concurrent same-key repeat keeps the Retry-After on a refusal that freed the key', async () => {
    const { promise: gated, resolve: release } = Promise.withResolvers<void>();
    const { handler, requests } = editingFixture(async () => {
      await gated;
      throw new BrainBusyError('session-limit', 10);
    });
    const call = async () =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({
            brainId: 'local',
            content: 'First.\n',
            mode: 'append',
            idempotencyKey: KEY,
          }),
        }),
      );
    const first = call();
    const joiner = call();
    release();
    const [firstAnswer, joinerAnswer] = await Promise.all([first, joiner]);
    expect(firstAnswer.status).toBe(429);
    expect(joinerAnswer.status).toBe(429);
    expect(firstAnswer.headers.get('retry-after')).toBe('10');
    expect(joinerAnswer.headers.get('retry-after')).toBe('10');
    expect(requests).toHaveLength(1);
    const repeat = await call();
    expect(repeat.status).toBe(429);
    expect(repeat.headers.get('retry-after')).toBe('10');
    expect(requests).toHaveLength(2);
  });

  test('a concurrent same-key repeat of a kept failure keeps the header for the first caller alone', async () => {
    const { promise: gated, resolve: release } = Promise.withResolvers<void>();
    const { handler, requests } = editingFixture(async () => {
      await gated;
      throw new AgentSessionCapacityError(256);
    });
    const call = async () =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({
            brainId: 'local',
            content: 'First.\n',
            mode: 'append',
            idempotencyKey: KEY,
          }),
        }),
      );
    const first = call();
    const joiner = call();
    release();
    const [firstAnswer, joinerAnswer] = await Promise.all([first, joiner]);
    expect(firstAnswer.status).toBe(503);
    expect(joinerAnswer.status).toBe(503);
    expect(firstAnswer.headers.get('retry-after')).toBe('10');
    expect(joinerAnswer.headers.get('retry-after')).toBeNull();
    expect(requests).toHaveLength(1);
    const repeat = await call();
    expect(repeat.status).toBe(503);
    expect(repeat.headers.get('retry-after')).toBeNull();
    expect(requests).toHaveLength(1);
  });

  test('the etag an edit answers leaves out a peer change saved while the edit was stored', async () => {
    const live = new Document('alpha.md');
    applyAgentMarkdownWrite(live, '# Alpha\n\nFirst.\n', 'replace');
    const produced: string[] = [];
    let peerEdits = 1;
    const kernel = kernelOver(live, {
      writeContent: async (session, _name, _attribution, mutate, authority) => {
        assertBrainMutationAuthority(authority);
        const staged = new Document('alpha.md');
        Y.applyUpdate(staged, Y.encodeStateAsUpdate(session.dc.document));
        const before = Y.encodeStateVector(staged);
        staged.transact(() => mutate(staged), session.origin);
        produced.push(staged.getText('source').toString());
        const bytes = Y.encodeStateAsUpdate(staged, before);
        staged.destroy();
        await Promise.resolve();
        if (peerEdits-- > 0)
          live.getText('source').insert(live.getText('source').length, 'Peer.\n');
        Y.applyUpdate(session.dc.document, bytes, session.origin);
      },
    });
    const { api } = editingFixture((request) => editBrainDocumentWithSource(kernel, request));
    const edited = await api.brains.documents.content.findReplace({
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'First.',
      replace: 'First, edited.',
    });
    expect(live.getText('source').toString()).toContain('Peer.');
    expect(edited.etag).toBe(documentEtag(ALPHA_FIXTURE_ID, produced[0] ?? ''));
    await expect(
      api.brains.documents.content.findReplace({
        brainId: 'local',
        documentId: ALPHA_FIXTURE_ID,
        find: 'Peer.',
        replace: 'Peer, unseen.',
        ifMatch: edited.etag,
      }),
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      data: { etag: documentEtag(ALPHA_FIXTURE_ID, live.getText('source').toString()) },
    });
    expect(live.getText('source').toString()).not.toContain('Peer, unseen.');
  });

  test('records on the request span how each edit ended', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      const OTHER_KEY = '0b7e2d5c-1a43-4c55-8f1e-7d9b2c3a4e66';
      const LAST_KEY = '9d2a4f60-3b1c-4e7a-8c55-1f0e6b2d7a39';
      const BROKEN_KEY = '3c8e1f27-6d4b-4a90-9e15-2b7f0c5d8a43';
      const LARGE_KEY = '5e9d3c84-2f6a-4b71-a038-7c4d1e9b5f20';
      const FULL_KEY = '7a1f4e62-9c3b-4d58-8e07-1b6a2c9d4f35';
      const answers: Record<string, () => BrainEdit> = {
        a: () => EDITED,
        stale: () => {
          throw new StaleEtagError('"r-current"');
        },
        busy: () => {
          throw new BrainBusyError('session-limit', 5);
        },
        broken: () => {
          throw new Error('lost the store');
        },
        committed: () => {
          throw new ORPCError('SERVICE_UNAVAILABLE', {
            message: 'The storage failed after the change was saved.',
            data: { reason: 'storage_error', committed: true },
          });
        },
        large: () => ({
          ...EDITED,
          answer: { ...EDITED.answer, padding: 'x'.repeat(480 * 1024) },
        }),
      };
      const { handler } = editingFixture(async (request) => {
        const answer = answers[String(request.body.find)];
        if (answer === undefined) throw new Error(`no answer for ${String(request.body.find)}`);
        return answer();
      });
      const traced = async (
        body: Record<string, unknown>,
        headers: Record<string, string> = {},
      ) => {
        let status = 0;
        const path = `/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`;
        await withApiRequestTelemetry(
          { headers: {} },
          {
            method: 'POST',
            requestId: undefined,
            routeTemplate: '/v1/*',
            url: path,
            getStatus: () => status,
          },
          async () => {
            status = (
              await handler(
                new Request(`${ORIGIN}${path}`, {
                  method: 'POST',
                  headers: {
                    'openknowledge-connection-type': 'cli',
                    'content-type': 'application/json',
                    ...headers,
                  },
                  body: JSON.stringify({ replace: 'b', ...body }),
                }),
              )
            ).status;
          },
        );
        const attributes = exporter.getFinishedSpans().at(-1)?.attributes;
        return [
          attributes?.['api.document.edit.outcome'],
          attributes?.['api.document.edit.replayed'],
          attributes?.['api.document.edit.committed'],
          attributes?.['api.document.edit.caller'],
          attributes?.['http.response.status_code'],
        ];
      };
      expect(await traced({ find: 'a', idempotencyKey: KEY })).toEqual([
        'applied',
        false,
        undefined,
        'local',
        200,
      ]);
      expect(await traced({ find: 'a', idempotencyKey: KEY })).toEqual([
        'applied',
        true,
        undefined,
        'local',
        200,
      ]);
      expect(await traced({ find: 'stale', idempotencyKey: KEY })).toEqual([
        'key-reused',
        false,
        undefined,
        'local',
        409,
      ]);
      expect(
        await traced({ find: 'stale', ifMatch: documentEtag(ALPHA_FIXTURE_ID, 'Old.\n') }),
      ).toEqual(['stale-etag', false, undefined, 'local', 412]);
      expect(await traced({ find: 'busy' })).toEqual(['refused', false, undefined, 'local', 429]);
      expect(await traced({ find: 'a' }, { [SESSION_NAME_HEADER]: '   ' })).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        400,
      ]);
      expect(await traced({ find: 'broken', idempotencyKey: BROKEN_KEY })).toEqual([
        'error',
        false,
        undefined,
        'local',
        500,
      ]);
      expect(await traced({ find: 'broken', idempotencyKey: BROKEN_KEY })).toEqual([
        'error',
        true,
        undefined,
        'local',
        500,
      ]);
      expect(await traced({ find: 'committed', idempotencyKey: OTHER_KEY })).toEqual([
        'error',
        false,
        true,
        'local',
        503,
      ]);
      expect(await traced({ find: 'large', idempotencyKey: LAST_KEY })).toEqual([
        'applied',
        false,
        undefined,
        'local',
        200,
      ]);
      expect(await traced({ find: 'large', idempotencyKey: LARGE_KEY })).toEqual([
        'applied',
        false,
        undefined,
        'local',
        200,
      ]);
      expect(await traced({ find: 'a', idempotencyKey: FULL_KEY })).toEqual([
        'caller-answers-full',
        false,
        undefined,
        'local',
        429,
      ]);
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
  });

  test('an agent name sent without a connection id runs the edit', async () => {
    const live = new Document('alpha.md');
    live.getText('source').insert(0, 'alpha body');
    const { handler } = editingFixture((request) =>
      editBrainDocumentWithSource(kernelOver(live), request),
    );
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [CONNECTION_TYPE_HEADER]: 'cli',
          [SESSION_NAME_HEADER]: 'Release bot',
        },
        body: JSON.stringify({ find: 'body', replace: 'text' }),
      }),
    );
    expect(response.status).toBe(200);
    expect(live.getText('source').toString()).toBe('alpha text');
  });

  test('a blank agent name is refused before the edit runs', async () => {
    const live = new Document('alpha.md');
    live.getText('source').insert(0, 'alpha body');
    const { handler, requests } = editingFixture((request) =>
      editBrainDocumentWithSource(kernelOver(live), request),
    );
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          [SESSION_NAME_HEADER]: '   ',
        },
        body: JSON.stringify({ find: 'a', replace: 'b' }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'AGENT_HEADER_INVALID',
      message: `${SESSION_NAME_HEADER} is invalid. Send a ${SESSION_ID_HEADER} of 1 to 64 ASCII letters, digits, _ or -, a nonempty ${SESSION_NAME_HEADER}, or both; or leave both out to credit the change to the signed-in person.`,
      data: { field: SESSION_NAME_HEADER },
    });
    expect(requests).toHaveLength(0);
    expect(live.getText('source').toString()).toBe('alpha body');
  });

  const patchWith = (
    handler: (request: Request) => Promise<Response>,
    headers: object,
    body = {},
  ) =>
    handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({ find: 'a', replace: 'b', ...body }),
      }),
    );

  const writeMalformedEtag = (handler: (request: Request) => Promise<Response>, headers: object) =>
    handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({ content: 'x', mode: 'append', ifMatch: 'not-an-etag' }),
      }),
    );

  test.each([
    [
      'a connection id alone keys the edit to that connection on the api door',
      { [SESSION_ID_HEADER]: 'writer-7' },
      'api-writer-7',
    ],
    [
      'a connection id carrying the mcp door prefix stays on the api door',
      { [SESSION_ID_HEADER]: 'mcp-writer-7' },
      'api-mcp-writer-7',
    ],
    [
      'a connection id claiming a sign-in session leaves the edit on its own session',
      { [SESSION_ID_HEADER]: 'sign-in-forged' },
      undefined,
    ],
    [
      'a connection id claiming a caller-scoped session leaves the edit on its own session',
      { [SESSION_ID_HEADER]: 'caller-forged' },
      undefined,
    ],
    ['no agent headers leave the edit on its own session', {}, undefined],
  ])('%s', async (_name, headers, connection) => {
    const { handler, requests } = editingFixture(async () => EDITED);
    const response = await patchWith(handler, headers);
    expect(response.status).toBe(200);
    const { sessionId: session } = (await response.json()) as { sessionId: string };
    const [request] = requests;
    expect(request?.agent.rawAgentId).toBe(connection);
    expect(request?.sessionId).toBe(session);
    if (connection === undefined) expect(session).not.toMatch(/^api-/);
    else expect(session).toBe(connection);
    expect(request?.agent.displayName).toBe('Agent');
    expect(request?.attribution.actor).toBe('local');
  });

  function textDocumentWithEmoji() {
    const live = new Document('a.ts');
    live.getText('source').insert(0, 'A😀B');
    const before = Y.encodeStateVector(live);
    const { handler, idOf } = editingFixture((request) =>
      editBrainDocumentWithSource(kernelOver(live), request),
    );
    const post = (route: string, body: object) =>
      handler(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${idOf(storedDocumentPath('a.ts'))}/content/${route}`,
          {
            method: 'POST',
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: JSON.stringify({ brainId: 'local', ...body }),
          },
        ),
      );
    const unchanged = () => {
      expect(live.getText('source').toString()).toBe('A😀B');
      expect(Y.encodeStateVector(live)).toEqual(before);
    };
    return { post, unchanged, text: () => live.getText('source').toString() };
  }

  test('a patch whose find is half of an emoji is refused and the text document keeps its bytes', async () => {
    const { post, unchanged } = textDocumentWithEmoji();
    const response = await post('find-replace', { find: '\ud83d', replace: 'x' });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain('zero-based UTF-16 offset 0');
    unchanged();
  });

  test.each([
    [
      'a patch whose replacement holds a lone surrogate',
      'find-replace',
      { find: 'B', replace: 'C\ude00' },
    ],
    [
      'a write whose content holds a lone surrogate',
      'write',
      { content: '\ude00', mode: 'append' },
    ],
  ])('%s is refused and the text document keeps its bytes', async (_name, route, body) => {
    const { post, unchanged } = textDocumentWithEmoji();
    const response = await post(route, body);
    expect(response.status).toBe(400);
    unchanged();
  });

  test('an edit whose document name now holds another document is refused and writes nothing', async () => {
    const live = new Document('a.ts');
    live.getText('source').insert(0, 'A😀B');
    const before = Y.encodeStateVector(live);
    const kernel = kernelOver(live, {
      docRegistry: {
        admittedNames: async () => ['a.ts'],
        idForPath: () => NO_SUCH_ID,
      } as BrainEditingDependencies['docRegistry'],
    });
    const { handler, idOf } = editingFixture((request) =>
      editBrainDocumentWithSource(kernel, request),
    );
    const response = await handler(
      new Request(
        `${ORIGIN}/v1/brains/local/documents/${idOf(storedDocumentPath('a.ts'))}/content/write`,
        {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({ content: 'C', mode: 'append' }),
        },
      ),
    );
    expect(response.status).toBe(429);
    expect(Y.encodeStateVector(live)).toEqual(before);
  });

  test('a patch whose find and replacement are whole emoji edits the text document', async () => {
    const { post, text } = textDocumentWithEmoji();
    const response = await post('find-replace', { find: '😀', replace: '😁' });
    expect(response.status).toBe(200);
    expect(text()).toBe('A😁B');
  });

  test('a connection id the server rejects is refused before the edit runs', async () => {
    const live = new Document('alpha.md');
    live.getText('source').insert(0, 'alpha body');
    const { handler, requests } = editingFixture((request) =>
      editBrainDocumentWithSource(kernelOver(live), request),
    );

    const response = await patchWith(handler, { [SESSION_ID_HEADER]: 'bad agent!' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'AGENT_HEADER_INVALID',
      data: { field: SESSION_ID_HEADER },
    });
    expect(requests).toHaveLength(0);
    expect(live.getText('source').toString()).toBe('alpha body');
  });

  test('both agent headers on a host without a principal share the connection session', async () => {
    const { handler, requests } = editingFixture(async () => EDITED);
    const named = { [SESSION_ID_HEADER]: 'writer-7', [SESSION_NAME_HEADER]: 'scribe' };
    const response = await patchWith(handler, named);
    expect(response.status).toBe(200);
    const { sessionId: session } = (await response.json()) as { sessionId: string };
    expect(session).toBe('api-writer-7');
    expect(requests[0]?.sessionId).toBe('api-writer-7');
    expect(requests[0]?.agent.displayName).toBe('scribe');
    expect(requests[0]?.attribution.actor).toBe('agent-scribe');
  });

  test('a display name that is not an agent id keeps the connection session across edits', async () => {
    const { handler, requests } = editingFixture(async () => EDITED);
    const named = { [SESSION_ID_HEADER]: 'writer-7', [SESSION_NAME_HEADER]: 'Claude T1' };
    const sessions: string[] = [];
    for (let edit = 0; edit < 2; edit++) {
      const response = await patchWith(handler, named);
      expect(response.status).toBe(200);
      sessions.push(((await response.json()) as { sessionId: string }).sessionId);
    }
    expect(sessions).toEqual(['api-writer-7', 'api-writer-7']);
    expect(requests.map((request) => request.sessionId)).toEqual(['api-writer-7', 'api-writer-7']);
    expect(requests[0]?.agent.displayName).toBe('Claude T1');
  });

  test('a connection id alone is scoped to the principal that sent it', async () => {
    const { handler, requests } = editingFixture(
      async () => EDITED,
      {},
      undefined,
      (request) => ({
        principal: { id: request.headers.get('x-test-principal') ?? 'person-a' },
        client: { id: request.headers.get('x-test-client') ?? 'client-1' },
      }),
    );
    const sessionOf = async (principal: string, headers: object, client = 'client-1') => {
      const response = await patchWith(handler, {
        'x-test-principal': principal,
        'x-test-client': client,
        ...headers,
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { sessionId: string }).sessionId;
    };
    const alone = { [SESSION_ID_HEADER]: 'writer-7' };
    const first = await sessionOf('person-a', alone);
    expect(first).toMatch(/^api-caller-/);
    expect(await sessionOf('person-a', alone)).toBe(first);
    expect(await sessionOf('person-b', alone)).not.toBe(first);
    expect(await sessionOf('person-a', alone, 'client-2')).not.toBe(first);
    const forged = await sessionOf('person-b', {
      [SESSION_ID_HEADER]: first.slice('api-'.length),
      [SESSION_NAME_HEADER]: 'scribe',
    });
    expect(forged).not.toBe(first);
    expect(requests.at(-1)?.sessionId).toBe(forged);
  });

  test.each([
    ['unnamed', {}],
    ['named', { [SESSION_NAME_HEADER]: 'scribe' }],
  ] as const)(
    'one idempotency key sent from two connections is refused rather than replayed (%s)',
    async (_name, headers) => {
      const { handler, requests } = editingFixture(async () => EDITED);
      const patch = (connection: string) =>
        patchWith(
          handler,
          { ...headers, [SESSION_ID_HEADER]: connection },
          { idempotencyKey: KEY },
        );
      const first = await patch('writer-7');
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ sessionId: 'api-writer-7' });
      const again = await patch('writer-7');
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ sessionId: 'api-writer-7' });
      const other = await patch('writer-8');
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(requests).toHaveLength(1);
    },
  );

  function writerKey(
    headers: Record<string, string>,
    client?: { readonly id: string },
    principalId = 'local',
  ): string {
    const resolved = resolveActor({
      principalId,
      client,
      headers: { [CONNECTION_TYPE_HEADER]: 'cli', ...headers },
    });
    if (resolved.kind !== 'actor') throw new Error(resolved.detail);
    return writerPresenceKey(resolved.actor);
  }

  describe('agent presence', () => {
    type Stamp = { agentId: string; mode: string; currentDoc?: string; displayName?: string };

    function presenceRig(authorizeContext: Record<string, unknown> = {}) {
      const stamps: Stamp[] = [];
      const writer: AgentPresenceWriter = {
        setPresence: (agentId, entry) => {
          stamps.push({
            agentId,
            mode: entry.mode,
            currentDoc: entry.currentDoc,
            displayName: entry.displayName,
          });
        },
        touchMode: (agentId, mode) => {
          stamps.push({ agentId, mode });
        },
      };
      const live = new Document('alpha.md');
      live.getText('source').insert(0, 'a body');
      const kernel = kernelOver(live);
      const rig = editingFixture(
        (request) => editBrainDocumentWithSource(kernel, request),
        authorizeContext,
        undefined,
        () => ({}),
        writer,
      );
      return { ...rig, stamps };
    }

    const named = { [SESSION_ID_HEADER]: 'writer-7', [SESSION_NAME_HEADER]: 'Claude T1' };

    test('an identified edit shows its agent writing on the document under its writer key, then idle', async () => {
      const { handler, stamps } = presenceRig();
      const response = await patchWith(handler, named);
      expect(response.status).toBe(200);
      const agentId = writerKey(named);
      expect(stamps).toEqual([
        { agentId, mode: 'writing', currentDoc: 'alpha.md', displayName: 'Claude T1' },
        { agentId, mode: 'idle' },
      ]);
    });

    test('a connection id alone stamps presence under its writer key', async () => {
      const { handler, stamps } = presenceRig();
      const response = await patchWith(handler, { [SESSION_ID_HEADER]: 'writer-7' });
      expect(response.status).toBe(200);
      const agentId = writerKey({ [SESSION_ID_HEADER]: 'writer-7' });
      expect(stamps.map(({ agentId, mode }) => [agentId, mode])).toEqual([
        [agentId, 'writing'],
        [agentId, 'idle'],
      ]);
    });

    test('an edit that fails after admission still returns its agent to idle', async () => {
      const { handler, stamps } = presenceRig();
      const response = await patchWith(handler, named, { find: 'not in the document' });
      expect(response.status).toBe(404);
      expect(stamps.map(({ mode }) => mode)).toEqual(['writing', 'idle']);
    });

    test('an edit from no identified agent stamps no presence', async () => {
      const { handler, stamps } = presenceRig();
      expect((await patchWith(handler, {})).status).toBe(200);
      expect(stamps).toEqual([]);
    });

    test('an edit refused before it reaches the document stamps no presence', async () => {
      const guarded = presenceRig({
        actionAccess: {
          require: async () => ({
            assertCurrent() {
              throw new ORPCError('FORBIDDEN', {
                data: { reason: 'superseded', permission: 'can_edit', retryable: false },
              });
            },
          }),
        },
      });
      expect((await patchWith(guarded.handler, named)).status).toBe(403);
      const reserved = presenceRig();
      expect((await writeMalformedEtag(reserved.handler, named)).status).toBe(400);
      expect([...guarded.stamps, ...reserved.stamps]).toEqual([]);
    });

    test('a replayed edit does not stamp presence again', async () => {
      const { handler, stamps } = presenceRig();
      const keyed = { idempotencyKey: KEY };
      expect((await patchWith(handler, named, keyed)).status).toBe(200);
      expect((await patchWith(handler, named, keyed)).status).toBe(200);
      expect(stamps.map(({ mode }) => mode)).toEqual(['writing', 'idle']);
    });
  });

  describe('agent flash', () => {
    function flashRig(caller?: (request: Request) => Record<string, unknown>) {
      const live = new Document('alpha.md');
      live.getText('source').insert(0, 'alpha body');
      const kernel = kernelOver(live);
      const rig = editingFixture(
        (request) => editBrainDocumentWithSource(kernel, request),
        {},
        undefined,
        caller,
      );
      const flashes = () => Object.fromEntries(live.getMap('agent-flash').entries());
      return { ...rig, live, flashes };
    }

    const named = { [SESSION_ID_HEADER]: 'writer-7', [SESSION_NAME_HEADER]: 'Claude T1' };

    test('an identified patch stamps one flash entry under its writer key with the changed blocks', async () => {
      const { handler, live, flashes } = flashRig();
      const response = await patchWith(handler, named, { find: 'body', replace: 'text' });
      expect(response.status).toBe(200);
      expect(live.getText('source').toString()).toBe('alpha text');
      expect(flashes()).toEqual({
        [writerKey(named)]: {
          agentId: writerKey(named),
          timestamp: expect.any(Number),
          type: 'insert',
          description: 'Patched (Claude T1): body',
          changedBlocks: { from: 0, to: 1 },
          principalId: 'local',
        },
      });
    });

    test('an identified write stamps its flash in the same transaction as the content', async () => {
      const { handler, live, flashes } = flashRig();
      const flashTransactions: boolean[] = [];
      live.getMap('agent-flash').observe((event) => {
        flashTransactions.push(event.transaction.changed.has(live.getText('source')));
      });
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/write`, {
          method: 'POST',
          headers: {
            'openknowledge-connection-type': 'cli',
            'content-type': 'application/json',
            ...named,
          },
          body: JSON.stringify({ content: 'second line', mode: 'append' }),
        }),
      );
      expect(response.status).toBe(200);
      expect(flashes()[writerKey(named)]).toMatchObject({
        description: 'Added (Claude T1): second line',
      });
      expect(flashTransactions).toEqual([true]);
    });

    test.each([
      ['a connection id alone', { [SESSION_ID_HEADER]: 'writer-7' }],
      ['a connection id and a display name that is not an agent id', named],
    ])('%s sent by two principals leaves one flash entry per principal', async (_, headers) => {
      const { handler, flashes } = flashRig((request) => {
        const principal = request.headers.get('x-test-principal') ?? 'person-a';
        return {
          context: { workspaceId: 'local', actor: { kind: 'principal', id: principal } },
          principal: { id: principal },
          client: { id: 'client-1' },
        };
      });
      const edit = async (principal: string, replace: string) => {
        const response = await patchWith(
          handler,
          { 'x-test-principal': principal, ...headers },
          { find: replace === 'one' ? 'body' : replace === 'two' ? 'one' : 'two', replace },
        );
        expect(response.status).toBe(200);
      };
      await edit('person-a', 'one');
      await edit('person-b', 'two');
      await edit('person-a', 'three');
      const keys = Object.keys(flashes());
      expect(keys).toHaveLength(2);
      expect(keys.toSorted()).toEqual(
        [
          writerKey(headers, { id: 'client-1' }, 'person-a'),
          writerKey(headers, { id: 'client-1' }, 'person-b'),
        ].toSorted(),
      );
    });

    test("an edit sent from the chat's own connection by our Desktop app names that chat in its flash", async () => {
      const { handler, flashes } = flashRig(() => ({
        principal: { id: 'person-a' },
        client: { id: 'ok-desktop' },
      }));
      const response = await patchWith(
        handler,
        {
          [CONNECTION_TYPE_HEADER]: 'desktop_acp_cli',
          [SESSION_ID_HEADER]: 'chat-1',
          [SESSION_NAME_HEADER]: 'Claude T1',
        },
        { find: 'body', replace: 'text' },
      );
      expect(response.status).toBe(200);
      expect(Object.values(flashes())).toEqual([
        expect.objectContaining({
          agentId: writerKey(
            {
              [CONNECTION_TYPE_HEADER]: 'desktop_acp_cli',
              [SESSION_ID_HEADER]: 'chat-1',
              [SESSION_NAME_HEADER]: 'Claude T1',
            },
            { id: 'ok-desktop' },
          ),
          threadId: 'chat-1',
          principalId: 'local',
        }),
      ]);
    });

    test('a session id sent outside a desktop chat names no chat thread', async () => {
      const { handler, flashes } = flashRig(() => ({
        principal: { id: 'person-a' },
        client: { id: 'client-1' },
      }));
      const response = await patchWith(
        handler,
        {
          [CONNECTION_TYPE_HEADER]: 'cli',
          [SESSION_ID_HEADER]: 'chat-1',
          [SESSION_NAME_HEADER]: 'Claude T1',
        },
        { find: 'body', replace: 'text' },
      );
      expect(response.status).toBe(200);
      expect(Object.values(flashes())).toEqual([
        expect.not.objectContaining({ threadId: expect.anything() }),
      ]);
    });

    test('an edit from no identified agent stamps no flash', async () => {
      const { handler, flashes } = flashRig();
      expect((await patchWith(handler, {}, { find: 'body', replace: 'text' })).status).toBe(200);
      expect(flashes()).toEqual({});
    });

    test("an edit that names an agent but sends no session ID is the person's: no agent flash and no agent session", async () => {
      const { handler, flashes } = flashRig(() => ({
        principal: { id: 'person-a' },
        client: {
          id: 'client-1',
          signIn: { resource: 'https://ok.example', sessionId: 'login-1' },
        },
      }));
      const named = await patchWith(
        handler,
        { [SESSION_NAME_HEADER]: 'claude-code' },
        { find: 'body', replace: 'text' },
      );
      expect(named.status).toBe(200);
      expect(((await named.json()) as { sessionId?: string }).sessionId ?? '').not.toMatch(/^api-/);
      expect(flashes()).toEqual({});
    });

    test('a signed-in client keeps a reserved connection on its sign-in session, refuses malformed identity, and flashes a valid named connection', async () => {
      const { handler, live, flashes } = flashRig(() => ({
        principal: { id: 'person-a' },
        client: {
          id: 'client-1',
          signIn: { resource: 'https://ok.example', sessionId: 'login-1' },
        },
      }));
      const named = await patchWith(handler, { [SESSION_NAME_HEADER]: '   ' });
      expect(named.status).toBe(400);
      expect(live.getText('source').toString()).toBe('alpha body');
      expect(flashes()).toEqual({});
      for (const [find, replace] of [
        ['body', 'one'],
        ['one', 'two'],
      ] as const)
        expect((await patchWith(handler, {}, { find, replace })).status).toBe(200);
      expect(flashes()).toEqual({});
      expect(live.getText('source').toString()).toBe('alpha two');
      const reserved = await patchWith(
        handler,
        { [SESSION_ID_HEADER]: 'sign-in-forged', [SESSION_NAME_HEADER]: 'Claude' },
        { find: 'two', replace: 'three' },
      );
      expect(reserved.status).toBe(200);
      const reservedSession = ((await reserved.json()) as { sessionId: string }).sessionId;
      expect(reservedSession).toMatch(/^api-sign-in-/);
      expect(live.getText('source').toString()).toBe('alpha three');
      const reservedKey = writerKey(
        { [SESSION_ID_HEADER]: 'sign-in-forged', [SESSION_NAME_HEADER]: 'Claude' },
        { id: 'client-1' },
      );
      expect(Object.keys(flashes())).toEqual([reservedKey]);
      const flashesBeforeMalformed = flashes();
      const malformed = await patchWith(
        handler,
        { [SESSION_ID_HEADER]: 'w'.repeat(65), [SESSION_NAME_HEADER]: 'Claude' },
        { find: 'three', replace: 'invalid' },
      );
      expect(malformed.status).toBe(400);
      expect(live.getText('source').toString()).toBe('alpha three');
      expect(flashes()).toEqual(flashesBeforeMalformed);
      const connected = {
        [SESSION_ID_HEADER]: 'writer-7',
        [SESSION_NAME_HEADER]: 'Claude',
      };
      const valid = await patchWith(handler, connected, { find: 'three', replace: 'five' });
      expect(valid.status).toBe(200);
      const validSession = ((await valid.json()) as { sessionId: string }).sessionId;
      expect(validSession).toMatch(/^api-caller-/);
      expect(live.getText('source').toString()).toBe('alpha five');
      expect(Object.keys(flashes()).toSorted()).toEqual(
        [reservedKey, writerKey(connected, { id: 'client-1' })].toSorted(),
      );
    });

    test('a named edit whose connection id is invalid stamps no flash, and a valid one keys both its edits the same', async () => {
      const { handler, live, flashes } = flashRig();
      const malformed = {
        [SESSION_ID_HEADER]: 'w'.repeat(65),
        [SESSION_NAME_HEADER]: 'Claude T1',
      };
      expect((await patchWith(handler, malformed, { find: 'body', replace: 'text' })).status).toBe(
        400,
      );
      expect(live.getText('source').toString()).toBe('alpha body');
      expect(flashes()).toEqual({});
      const labelled = {
        [SESSION_ID_HEADER]: 'writer-7',
        [SESSION_NAME_HEADER]: 'Claude T1',
      };
      expect((await patchWith(handler, labelled, { find: 'body', replace: 'prose' })).status).toBe(
        200,
      );
      expect((await patchWith(handler, labelled, { find: 'prose', replace: 'copy' })).status).toBe(
        200,
      );
      expect(Object.keys(flashes())).toEqual([writerKey(labelled)]);
    });

    test('a refused or failed edit stamps no flash', async () => {
      const failed = flashRig();
      expect((await patchWith(failed.handler, named, { find: 'not in the document' })).status).toBe(
        404,
      );
      const reserved = flashRig();
      expect((await writeMalformedEtag(reserved.handler, named)).status).toBe(400);
      expect({ ...failed.flashes(), ...reserved.flashes() }).toEqual({});
    });

    test('an edit that changes nothing stamps no flash', async () => {
      const { handler, flashes } = flashRig();
      expect((await patchWith(handler, named, { find: 'body', replace: 'body' })).status).toBe(200);
      expect(flashes()).toEqual({});
    });

    test('a frontmatter patch stamps no flash', async () => {
      const { handler, live, flashes } = flashRig();
      const response = await handler(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/frontmatter/patch`,
          {
            method: 'POST',
            headers: {
              'openknowledge-connection-type': 'cli',
              'content-type': 'application/json',
              ...named,
            },
            body: JSON.stringify({ set: { title: 'Alpha' } }),
          },
        ),
      );
      expect(response.status).toBe(200);
      expect(live.getText('source').toString()).toContain('title: Alpha');
      expect(flashes()).toEqual({});
    });

    test('a frontmatter patch that names nothing to change is a bad request', async () => {
      const { handler, live } = flashRig();
      const patch = (body: unknown) =>
        handler(
          new Request(
            `${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/frontmatter/patch`,
            {
              method: 'POST',
              headers: {
                'openknowledge-connection-type': 'cli',
                'content-type': 'application/json',
                ...named,
              },
              body: JSON.stringify(body),
            },
          ),
        );
      const refused = await patch({});
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: 'BAD_REQUEST' });
      expect(live.getText('source').toString()).not.toContain('title: Alpha');
      expect((await patch({ set: { title: 'Alpha' } })).status).toBe(200);
    });

    test('a replayed edit does not stamp its flash again', async () => {
      const { handler, flashes } = flashRig();
      const keyed = { find: 'body', replace: 'text', idempotencyKey: KEY };
      expect((await patchWith(handler, named, keyed)).status).toBe(200);
      const first = Object.values(flashes());
      expect(first).toHaveLength(1);
      expect((await patchWith(handler, named, keyed)).status).toBe(200);
      expect(Object.values(flashes())).toEqual(first);
    });
  });

  test('a size refusal reports the measured bytes and frees the edit key for a smaller retry', async () => {
    const { handler } = editingFixture(async ({ body }) => {
      if (body.replace === 'éé')
        throw new AgentWriteRefusedError('document-too-large', 'Too large.', {
          bytes: 4,
          limit: 3,
        });
      return EDITED;
    });
    const refusal = await patchWith(handler, {}, { replace: 'éé', idempotencyKey: KEY });
    expect(refusal.status).toBe(413);
    expect(await refusal.json()).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      data: {
        type: 'urn:openknowledge:error:payload-too-large',
        committed: false,
        bytes: 4,
        maxBytes: 3,
      },
    });
    expect((await patchWith(handler, {}, { replace: 'b', idempotencyKey: KEY })).status).toBe(200);
  });

  test('a bad request an edit answers arrives with its data', async () => {
    const badRequest = async (
      body: Record<string, unknown>,
      stub: () => Promise<BrainEdit> = async () => EDITED,
    ) => {
      const { handler } = editingFixture(stub);
      const response = await handler(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`,
          {
            method: 'POST',
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: JSON.stringify({
              brainId: 'local',
              find: 'a',
              replace: 'b',
              ...body,
            }),
          },
        ),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const invalid = await badRequest({ idempotencyKey: 'nope' });
    expect(invalid.status).toBe(400);
    expect(invalid.body).not.toHaveProperty('defined');
    expect(invalid.body.data).toMatchObject({ issues: expect.any(Array) });
    const tooLarge = await badRequest({}, async () => {
      throw operationProblem(413, 'payload-too-large', 'The document is too large.');
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.code).toBe('PAYLOAD_TOO_LARGE');
    expect(tooLarge.body).not.toHaveProperty('defined');
    expect(tooLarge.body.data).toEqual({
      committed: false,
      type: 'urn:openknowledge:error:payload-too-large',
    });
    const inConflict = await badRequest({}, async () => {
      throw operationProblem(400, 'document-in-conflict', 'The document has a conflict.');
    });
    expect(inConflict.status).toBe(409);
    expect(inConflict.body).not.toHaveProperty('defined');
    expect(inConflict.body.code).toBe('DOCUMENT_IN_CONFLICT');
    expect(inConflict.body.data).toBeUndefined();
  });

  test('a repeat of an edit whose answer the budget forgot answers the applied change without its answer', async () => {
    const forgotten: unknown[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: () => {},
      info: () => {},
      debug: () => {},
      warn: (data, message) => {
        if (name === 'public-api.document-edits') forgotten.push({ data, message });
      },
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      const { handler, requests } = editingFixture(async () => ({
        ...EDITED,
        answer: { ...EDITED.answer, padding: 'x'.repeat(1100 * 1024) },
      }));
      const path = `/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`;
      const REQUEST_ID = 'req_01.abc-DEF';
      const call = async (idempotencyKey: string) => {
        let status = 0;
        let response: Response | undefined;
        await withApiRequestTelemetry(
          { headers: {} },
          {
            method: 'POST',
            requestId: undefined,
            routeTemplate: '/v1/*',
            url: path,
            getStatus: () => status,
          },
          async () => {
            response = await handler(
              new Request(`${ORIGIN}${path}`, {
                method: 'POST',
                headers: {
                  'openknowledge-connection-type': 'cli',
                  'content-type': 'application/json',
                  'x-request-id': REQUEST_ID,
                },
                body: JSON.stringify({
                  brainId: 'local',
                  find: 'a',
                  replace: 'b',
                  idempotencyKey,
                }),
              }),
            );
            status = response.status;
          },
        );
        const attributes = exporter.getFinishedSpans().at(-1)?.attributes;
        return { response: response as Response, attributes };
      };
      const applied = await call(KEY);
      expect(applied.response.status).toBe(200);
      expect(applied.attributes).toMatchObject({
        'api.document.edit.outcome': 'applied',
        'http.response.status_code': 200,
      });
      const repeat = await call(KEY);
      expect(repeat.response.status).toBe(503);
      expect(repeat.response.headers.get('retry-after')).toBeNull();
      expect(await repeat.response.json()).toEqual({
        code: 'STORAGE_ERROR',
        message:
          'The change was applied, but the server no longer remembers its answer because the remembered answers filled the budget. Do not send this change again, even if the document no longer shows it.',
        data: { committed: true },
      });
      expect(repeat.attributes).toMatchObject({
        'api.document.edit.outcome': 'forgotten',
        'api.document.edit.replayed': true,
        'api.document.edit.committed': true,
        'http.response.status_code': 503,
      });
      expect(requests).toHaveLength(1);
      expect(forgotten).toEqual([
        {
          data: {
            docName: 'alpha.md',
            kind: 'agent-patch',
            requestId: REQUEST_ID,
            answerLength: expect.any(Number),
            projectBudget: 8 * 1024 * 1024,
            callerBudget: 1024 * 1024,
            over: ['caller-answers'],
            reportedCommit: true,
          },
          message: 'Dropped a settled edit answer that no longer fit the remembered-answer budget.',
        },
      ]);
      const loggedAnswerLength = (forgotten[0] as { data: { answerLength: number } }).data
        .answerLength;
      expect(loggedAnswerLength).toBeGreaterThan(1100 * 1024);
      expect(loggedAnswerLength).toBeLessThan(1100 * 1024 + 4096);
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
  });

  test('a key reused for a different reference answers 409 without reaching the edit again', async () => {
    const { api, requests } = editingFixture(async () => EDITED);
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'a',
      replace: 'b',
      idempotencyKey: KEY,
    };
    await api.brains.documents.content.findReplace(request);
    await expect(
      api.brains.documents.content.findReplace({ ...request, summary: 'Second pass.' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(requests).toHaveLength(1);
  });

  test('a key reused for different change content answers 409 without reaching the edit again', async () => {
    const { api, requests } = editingFixture(async () => EDITED);
    const request = {
      brainId: 'local',
      documentId: ALPHA_FIXTURE_ID,
      find: 'a',
      replace: 'b',
      idempotencyKey: KEY,
    };
    await api.brains.documents.content.findReplace(request);
    await expect(
      api.brains.documents.content.findReplace({ ...request, replace: 'c' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(requests).toHaveLength(1);
  });

  test('an admission refusal answers BRAIN_BUSY with the store Retry-After', async () => {
    const { handler } = editingFixture(() => new Promise(() => {}));
    const edit = (idempotencyKey: string) =>
      handler(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`,
          {
            method: 'POST',
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: JSON.stringify({
              brainId: 'local',
              find: 'a',
              replace: 'b',
              idempotencyKey,
            }),
          },
        ),
      );
    for (let index = 0; index < 16; index += 1) void edit(randomUUID());
    const refused = await edit(KEY);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe(String(WRITE_TIMEOUT_MS / 1000));
    expect(await refused.json()).toMatchObject({
      code: 'BRAIN_BUSY',
      message:
        'Too many of your keyed answers are remembered right now. Retry with the same key after `Retry-After`.',
    });
  });

  test('a read refused while its document settles answers with the busy refusal the write path sends', async () => {
    const { handler: writes } = editingFixture(() => new Promise(() => {}));
    const edit = (idempotencyKey: string) =>
      writes(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`,
          {
            method: 'POST',
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: JSON.stringify({
              brainId: 'local',
              find: 'a',
              replace: 'b',
              idempotencyKey,
            }),
          },
        ),
      );
    for (let index = 0; index < 16; index += 1) void edit(randomUUID());
    const written = (await (await edit(KEY)).json()) as { code: string };
    const { handler: reads } = fixture(async () => {
      throw new BrainBusyError('document-settling', 1);
    });

    for (const route of ['content?path=alpha.md', `${ALPHA_FIXTURE_ID}/headings`]) {
      const refused = await reads(
        new Request(`${ORIGIN}/v1/brains/local/documents/${route}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('1');
      const body = (await refused.json()) as { code: string; data?: Record<string, unknown> };
      expect(body.code).toBe('BRAIN_BUSY');
      expect(body.code).toBe(written.code);
      expect(body.data).toBeUndefined();
    }
  });

  test('an edit that fails after committing logs the failure with its request id once', async () => {
    const failures: unknown[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: (data, message) => {
        if (name === 'public-api.document-edits') failures.push({ data, message });
      },
      info: () => {},
      debug: () => {},
      warn: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const { handler, requests } = editingFixture(async () => {
      throw new CommittedChangeError(new Error('could not read the links'), 'answer', {});
    });
    const call = async (idempotencyKey: string) =>
      handler(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`,
          {
            method: 'POST',
            headers: {
              'openknowledge-connection-type': 'cli',
              'content-type': 'application/json',
              'x-request-id': 'req_01.abc-DEF',
            },
            body: JSON.stringify({
              brainId: 'local',
              find: 'a',
              replace: 'b',
              idempotencyKey,
            }),
          },
        ),
      );
    const first = await call(KEY);
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: true },
    });
    await call(KEY);
    expect(requests).toHaveLength(1);
    expect(failures).toEqual([
      {
        data: {
          docName: 'alpha.md',
          kind: 'agent-patch',
          requestId: 'req_01.abc-DEF',
          cause: { name: 'Error' },
        },
        message: 'A document edit failed after its change was committed.',
      },
    ]);
    expect(JSON.stringify(failures[0])).not.toContain('could not read the links');
  });

  test('an edit whose committed failure is a mapped refusal logs the root class without fault text', async () => {
    const failures: unknown[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: (data, message) => {
        if (name === 'public-api.document-edits') failures.push({ data, message });
      },
      info: () => {},
      debug: () => {},
      warn: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const { handler, requests } = editingFixture(async () => {
      throw new CommittedChangeError(
        operationProblem(409, 'document-in-conflict', 'The store refused the change.'),
        'answer',
        {},
      );
    });
    const first = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_FIXTURE_ID}/content/find-replace`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          'x-request-id': 'req_01.abc-DEF',
        },
        body: JSON.stringify({
          brainId: 'local',
          find: 'a',
          replace: 'b',
          idempotencyKey: KEY,
        }),
      }),
    );
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: true },
    });
    expect(requests).toHaveLength(1);
    expect(failures).toEqual([
      {
        data: {
          docName: 'alpha.md',
          kind: 'agent-patch',
          requestId: 'req_01.abc-DEF',
          cause: { name: 'ProjectOperationError' },
        },
        message: 'A document edit failed after its change was committed.',
      },
    ]);
    expect(JSON.stringify(failures[0])).not.toContain('The store refused the change.');
  });
});

describe('document-scoped request authority', () => {
  test('access revoked while a read builds its document refuses the content and headings reads as it refuses the single read', async () => {
    let current = true;
    const assertCurrent = () => {
      if (!current) throw new ORPCError('FORBIDDEN');
    };
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: (name) => name === 'alpha.md',
        readDoc: async () => ({ ok: true, content: '# Alpha\n', docExt: '.md', lifecycle: null }),
      },
      registry: {
        list: () => [storedDocumentPath('alpha.md')],
        idForPath: (name) => (name === 'alpha.md' ? ALPHA_FIXTURE_ID : undefined),
        pathForId: (id) => (id === ALPHA_FIXTURE_ID ? storedDocumentPath('alpha.md') : undefined),
        folderGraph: () => [],
        recordedTimes: () => recordedAt(['alpha.md']),
      },
      documentItem: async (documentPath) => {
        if (documentPath !== 'alpha.md') return undefined;
        current = false;
        return {
          kind: 'document',
          id: ALPHA_FIXTURE_ID,
          path: 'alpha.md',
          title: 'Alpha',
          documentType: 'markdown',
          size: 8,
          version: 'ep1.4',
          executable: false,
          createdAt: RECORDED_AT_ISO,
          updatedAt: RECORDED_AT_ISO,
        };
      },
      authorize: async () => ({
        outcome: 'resolved',
        resourceAccess: {
          scope: 'documents',
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            assertRequestCurrent() {},
            requireDocument: async (documentId) => {
              assertCurrent();
              return { documentId, assertCurrent };
            },
          },
        },
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
      }),
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: ORIGIN,
      fetch: (url, init) => handler(new Request(url, asCli(init))),
    });
    const ref = { brainId: 'local', documentId: ALPHA_FIXTURE_ID };
    for (const read of [
      () => api.brains.documents.get(ref),
      () => api.brains.documents.content.get(ref),
      () => api.brains.documents.headings.list(ref),
    ]) {
      current = true;
      await expect(read()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  function scoped(
    readDoc?: DocumentReadService['readDoc'],
    idForPath?: (name: DocumentPath) => string | undefined,
    resolveLinkedPath?: (path: string) => string | undefined,
  ) {
    const rig = fixture(readDoc, idForPath, resolveLinkedPath);
    let current = true;
    const requireDocument = vi.fn(async (documentId: string, permission: string) => {
      if (documentId !== ONE_ID || permission !== 'can_view' || !current)
        throw new ORPCError('FORBIDDEN');
      return {
        documentId,
        assertCurrent() {
          if (!current) throw new ORPCError('FORBIDDEN');
        },
      };
    });
    rig.authorize.mockImplementation(async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'guest' } },
      resourceAccess: {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: { assertRequestCurrent() {}, requireDocument },
      },
    }));
    return {
      ...rig,
      requireDocument,
      revoke: () => {
        current = false;
      },
    };
  }

  const LEASE_REFUSALS = [
    { reason: 'stale', code: 'BRAIN_ACTION_STALE' },
    { reason: 'superseded', code: 'BRAIN_ACTION_SUPERSEDED' },
  ] as const;

  test.each(LEASE_REFUSALS)(
    'every document read answers a request whose access is $reason with its declared $code',
    async ({ reason, code }) => {
      const { api, authorize } = fixture();
      authorize.mockResolvedValue({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'guest' } },
        resourceAccess: {
          ...FILE_GUEST_ACCESS,
          documentAccess: {
            ...FILE_GUEST_ACCESS.documentAccess,
            assertRequestCurrent() {
              throw new BrainActionDeniedError(reason, { permission: 'can_view' });
            },
          },
        },
      });
      const byId = { brainId: 'local', documentId: ONE_ID };
      const byPath = { brainId: 'local', path: 'notes/one.md' };
      for (const read of [
        () => api.brains.documents.get(byId),
        () => api.brains.documents.lookup(byPath),
        () => api.brains.documents.content.get(byId),
        () => api.brains.documents.content.lookup(byPath),
        () => api.brains.documents.headings.list(byId),
      ])
        await expect(read()).rejects.toMatchObject({ code, defined: true });
    },
  );

  test.each(LEASE_REFUSALS)(
    'the slide source of a missing deck answers not found to a member whose brain access is $reason',
    async ({ reason }) => {
      const { api, authorize } = fixture();
      authorize.mockResolvedValue({
        outcome: 'resolved',
        context: {
          workspaceId: 'local',
          actor: { kind: 'principal', id: 'member' },
          actionAccess: {
            require: async (permission) => {
              throw new BrainActionDeniedError(reason, { permission });
            },
          },
        },
      });

      await expect(
        api.brains.documents.slideSource.get({
          params: { brainId: 'local', documentId: NO_SUCH_ID },
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', defined: true });
    },
  );

  test('a file guest reading through a link path gets the not-found a hidden file gets', async () => {
    const { api } = scoped(undefined, undefined, (path) =>
      path.startsWith('alias/') ? `notes/${path.slice('alias/'.length)}` : undefined,
    );
    const outcomes = async (path: string) =>
      Promise.all(
        [
          api.brains.documents.content.lookup({ brainId: 'local', path }),
          api.brains.documents.lookup({ brainId: 'local', path }),
        ].map((call) =>
          call.then(
            () => 'read',
            (error: { code: string }) => error.code,
          ),
        ),
      );

    expect(await outcomes('notes/one.md')).toEqual(['read', 'read']);
    expect(await outcomes('alias/one.md')).toEqual(await outcomes('notes/two.md'));
    expect(await outcomes('alias/one.md')).toEqual(['NOT_FOUND', 'NOT_FOUND']);
  });

  test('a file guest hears the brain is not found for anything it cannot open, and a member hears the document is not found', async () => {
    const KEY = '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11';
    const GONE_ID = `${ID_STEM}aaa9`;
    const idForPath = (name: DocumentPath) =>
      name === 'notes/gone.md' ? GONE_ID : NAME_IDS.get(name);
    const linkedTo = (path: string) =>
      path.startsWith('alias/') ? `notes/${path.slice('alias/'.length)}` : undefined;
    const guest = scoped(undefined, idForPath, linkedTo);
    const member = fixture(undefined, idForPath, linkedTo);
    const routes = (path: string, id: string) => [
      { method: 'GET', route: `content?path=${path}` },
      { method: 'GET', route: `lookup?path=${path}` },
      { method: 'GET', route: id },
      { method: 'GET', route: `${id}/content` },
      { method: 'GET', route: `${id}/headings` },
      {
        method: 'POST',
        route: `${id}/content/write`,
        body: { content: 'x', mode: 'append', idempotencyKey: KEY },
      },
      {
        method: 'POST',
        route: `${id}/content/find-replace`,
        body: { find: 'a', replace: 'b', idempotencyKey: KEY },
      },
      {
        method: 'POST',
        route: `${id}/content/frontmatter/patch`,
        body: { set: { a: 1 }, idempotencyKey: KEY },
      },
    ];
    const answer = async (
      handler: (request: Request) => Promise<Response>,
      call: ReturnType<typeof routes>[number],
    ) => {
      const response = await handler(
        new Request(
          `${ORIGIN}/v1/brains/local/documents/${call.route}`,
          asCli({
            method: call.method,
            ...(call.body === undefined
              ? {}
              : {
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(call.body),
                }),
          }),
        ),
      );
      return { status: response.status, body: await response.json() };
    };
    const brainNotFound = {
      status: 404,
      body: {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
      },
    };
    const documentNotFound = {
      status: 404,
      body: {
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
      },
    };
    const targets = [
      { target: 'a sibling', path: 'notes/two.md', id: `${ID_STEM}aaa2` },
      { target: 'a missing path', path: 'missing.md', id: NO_SUCH_ID },
      { target: 'a deleted document', path: 'notes/gone.md', id: GONE_ID },
      { target: 'a link to an unshared file', path: 'alias/two.md', id: NO_SUCH_ID },
      { target: 'a link to the shared file', path: 'alias/one.md', id: NO_SUCH_ID },
    ];
    for (const { target, path, id } of targets)
      for (const call of routes(path, id))
        expect(await answer(guest.handler, call), `${target}: ${call.route}`).toEqual(
          brainNotFound,
        );
    for (const { target, path, id } of targets.slice(1, 3))
      for (const call of routes(path, id).slice(0, 5))
        expect(await answer(member.handler, call), `${target}: ${call.route}`).toEqual(
          documentNotFound,
        );
  });

  test('reads one named file without listing its siblings or history', async () => {
    const { api, requireDocument } = scoped();
    expect(
      await api.brains.documents.content.lookup({ brainId: 'local', path: 'notes/one.md' }),
    ).toMatchObject({ content: '# notes/one.md\n' });
    expect(
      await api.brains.documents.lookup({ brainId: 'local', path: 'notes/one.md' }),
    ).toMatchObject({ id: ONE_ID });
    expect(
      await api.brains.documents.headings.list({ brainId: 'local', documentId: ONE_ID }),
    ).toMatchObject({ items: [{ text: 'notes/one.md' }] });
    await expect(
      api.brains.documents.content.lookup({ brainId: 'local', path: 'notes/two.md' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      api.brains.documents.versions.list({ brainId: 'local', documentId: ALPHA_ID }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(requireDocument.mock.calls).toEqual([
      ...Array.from({ length: 3 }, () => [ONE_ID, 'can_view']),
      [`${ID_STEM}aaa2`, 'can_view'],
    ]);
  });

  test('a document-scoped viewer reads bridged source without comment anchors', async () => {
    const threadId = '1ba0b1b7-6dc8-4ef9-9b75-46720e8c4567';
    const live = new Document('notes/one.md');
    onTestFinished(() => live.destroy());
    applyAgentMarkdownWrite(live, 'Shared passage.\n', 'replace');
    const detach = setupServerObservers({
      doc: live,
      xmlFragment: live.getXmlFragment('default'),
      ytext: live.getText('source'),
      mdManager,
      schema,
      documentPath: 'notes/one.md',
    });
    onTestFinished(detach);
    const parsed = schema.nodeFromJSON(mdManager.parse('Updated shared passage.\n'));
    const marked = new Transform(parsed).addMark(
      1,
      7,
      schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }),
    ).doc;
    live.transact(() => {
      updateYFragment(live, live.getXmlFragment('default'), marked, {
        mapping: new Map(),
        isOMark: new Map(),
      });
    });
    expect(live.getXmlFragment('default').toString()).toContain(threadId);
    const reads = createDocumentReadService({
      hocuspocus: { documents: new Map([['notes/one.md', live]]) } as HocuspocusServer,
      docRegistry: { idForPath: () => 'doc-one' } as DocRegistry,
      collaborationPersistence: {} as Parameters<
        typeof createDocumentReadService
      >[0]['collaborationPersistence'],
      lifecycleOf: () => null,
    });
    const rig = scoped(reads.readDoc);
    const response = await rig.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=notes/one.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('Updated shared passage.');
    expect(rig.requireDocument).toHaveBeenCalledWith(ONE_ID, 'can_view');
    expect(body).not.toContain(threadId);
    expect(body).not.toContain(COMMENT_THREAD_MARK_NAME);
  });

  test('discards a read completed after guest revocation', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const rig = scoped(async () => {
      started.resolve();
      await finish.promise;
      return { ok: true, content: 'secret', docExt: '.md', lifecycle: null };
    });
    const pending = rig.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=notes/one.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    await started.promise;
    rig.revoke();
    finish.resolve();
    const response = await pending;
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('secret');
  });

  test('conceals a known unshared file exactly like a missing file', async () => {
    const rig = scoped();
    const unshared = await rig.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=notes/two.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    const missing = await rig.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=missing.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(unshared.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await unshared.json()).toEqual(await missing.json());
  });

  test('conceals an unshared document read by ID exactly like an ID no document has', async () => {
    const rig = scoped();
    for (const route of ['', '/content', '/headings']) {
      const answer = async (id: string) => {
        const response = await rig.handler(
          new Request(`${ORIGIN}/v1/brains/local/documents/${id}${route}`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        );
        return { status: response.status, body: await response.json() };
      };
      const unshared = await answer(`${ID_STEM}aaa2`);
      expect(unshared.status, route).toBe(404);
      expect(unshared, route).toEqual(await answer(NO_SUCH_ID));
    }
  });

  test('discards content if the shared path is rebound to another file during the read', async () => {
    let id = ONE_ID;
    const rig = scoped(
      async () => {
        id = `${ID_STEM}aaa2`;
        return { ok: true, content: 'unshared replacement', docExt: '.md', lifecycle: null };
      },
      () => id,
    );
    const response = await rig.handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/content?path=notes/one.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('unshared replacement');
  });

  test('writes, find and replace and frontmatter conceal unshared files exactly like missing files', async () => {
    const rig = scoped();
    const unshared = { id: NAME_IDS.get(storedDocumentPath('notes/two.md')) ?? '' };
    const missing = { id: NO_SUCH_ID };
    for (const route of ['write', 'find-replace', 'frontmatter'] as const) {
      const call = async (target: { id: string }) => {
        const idempotencyKey = randomUUID();
        const common = { brainId: 'local', documentId: target.id, idempotencyKey };
        try {
          if (route === 'write')
            await rig.api.brains.documents.content.write({
              ...common,
              content: 'x',
              mode: 'append',
            });
          else if (route === 'find-replace')
            await rig.api.brains.documents.content.findReplace({
              ...common,
              find: 'a',
              replace: 'b',
            });
          else
            await rig.api.brains.documents.content.frontmatter.patch({
              ...common,
              set: { title: 'x' },
            });
          throw new Error('Expected refusal');
        } catch (error) {
          expect(error).toMatchObject({ code: 'NOT_FOUND' });
          const refusal = error as ORPCError<string, unknown>;
          return { code: refusal.code, message: refusal.message, data: refusal.data };
        }
      };
      expect(await call(unshared)).toEqual(await call(missing));
    }
  });

  test('prewrite authorization refusal is telemetry refused while an unexpected fault is error', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      const rig = scoped();
      const call = async () => {
        let status = 0;
        const path = `/v1/brains/local/documents/${ONE_ID}/content/write`;
        await withApiRequestTelemetry(
          { headers: {} },
          {
            method: 'POST',
            requestId: undefined,
            routeTemplate: '/v1/*',
            url: path,
            getStatus: () => status,
          },
          async () => {
            status = (
              await rig.handler(
                new Request(`${ORIGIN}${path}`, {
                  method: 'POST',
                  headers: {
                    'openknowledge-connection-type': 'cli',
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify({
                    content: 'x',
                    mode: 'append',
                    idempotencyKey: randomUUID(),
                  }),
                }),
              )
            ).status;
          },
        );
        return [
          status,
          exporter.getFinishedSpans().at(-1)?.attributes['api.document.edit.outcome'],
        ];
      };
      expect(await call()).toEqual([403, 'refused']);
      rig.requireDocument.mockRejectedValue(new TypeError('unexpected adapter fault'));
      expect(await call()).toEqual([500, 'error']);
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
  });

  test('never uses brain authority as a fallback for a scoped viewer edit', async () => {
    const rig = scoped();
    await expect(
      rig.api.brains.documents.content.write({
        brainId: 'local',
        documentId: ONE_ID,
        content: 'forbidden',
        mode: 'append',
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(rig.requireDocument).toHaveBeenCalledWith(ONE_ID, 'can_edit');
  });
});

describe('orphan hints on a document write', () => {
  const HINT_IDS = new Map([
    [storedDocumentPath('notes/README.md'), `${ID_STEM}h001`],
    [storedDocumentPath('notes/orphan.md'), `${ID_STEM}h002`],
    [storedDocumentPath('notes/linked.md'), `${ID_STEM}h003`],
  ]);
  const idOf = (name: string): string => HINT_IDS.get(storedDocumentPath(name)) ?? NO_SUCH_ID;
  const keyedAppend = {
    brainId: 'local',
    documentId: idOf('notes/orphan.md'),
    content: 'New paragraph',
    mode: 'append',
    idempotencyKey: '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11',
  } as const;

  function hintsFixture(
    hasBacklinks: LinkGraphReads['hasBacklinks'],
    gate: WriteAdvisoryGate = createWriteAdvisoryGate(),
    documentEditIdempotency = createDocumentEditIdempotency(),
  ) {
    const links = { hasBacklinks: vi.fn(hasBacklinks) };
    const idForPath = vi.fn((name: DocumentPath) => HINT_IDS.get(name));
    const caller: { resourceAccess?: DocumentRequestAccess } = {};
    const handler = createBrainDocumentsPublicApi({
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      documents: {
        exists: () => true,
        readDoc: async () => ({ ok: false, reason: 'not-found' }),
      },
      registry: {
        list: () => [...HINT_IDS.keys()],
        idForPath,
        pathForId: (id) => [...HINT_IDS].find(([, known]) => known === id)?.[0],
        folderGraph: () => [],
        recordedTimes: () => recordedAt(['notes/README.md', 'notes/orphan.md', 'notes/linked.md']),
      },
      orphanHints: { links, gate },
      documentEditIdempotency,
      authorize: async () => ({
        ...caller,
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
      }),
      application: {
        editDocumentWithSource: async (request: BrainEditRequest) => ({
          answer: {
            appliedAt: '2026-10-27T00:00:00.000Z',
            detail: null,
            summary: null,
            warnings: [],
            brokenLinks: [],
            brokenLinkSuppression: null,
          },
          documentPath: request.documentPath,
          source: '# Edited\n',
        }),
      } as unknown as BrainApplication,
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: ORIGIN,
      fetch: (url, init) => handler(new Request(url, asCli(init))),
    });
    return { api, links, caller, idForPath };
  }

  test('a write to a page nothing links to answers a hint naming the hub of its folder', async () => {
    const { api, links } = hintsFixture(async () => false);
    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: idOf('notes/orphan.md'),
      content: '# Orphan',
      mode: 'replace',
    });
    expect(links.hasBacklinks).toHaveBeenCalledWith('notes/orphan.md');
    expect(answer.hints).toEqual([
      {
        kind: 'orphan',
        candidates: [
          expect.objectContaining({ id: idOf('notes/README.md'), path: 'notes/README.md' }),
        ],
        message:
          'This doc has no backlinks yet. To make it discoverable, consider linking from a parent hub doc (index/overview files in the folder tree): [[notes/README]].',
      },
    ]);
  });

  test('a write to a page another page links to answers no hint', async () => {
    const { api } = hintsFixture(async () => true);
    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: idOf('notes/linked.md'),
      content: '# Linked',
      mode: 'replace',
    });
    expect(answer.document.path).toBe('notes/linked.md');
    expect(answer.hints).toEqual([]);
  });

  test('a keyed write replays its original hints after the page gains a backlink', async () => {
    const { api, links } = hintsFixture(async () => false);
    const first = await api.brains.documents.content.write(keyedAppend);
    expect(first.hints).toHaveLength(1);
    links.hasBacklinks.mockResolvedValue(true);
    expect(await api.brains.documents.content.write(keyedAppend)).toEqual(first);
    expect(links.hasBacklinks).toHaveBeenCalledTimes(1);
  });

  test('a document-scoped retry omits hints from a previous project-scoped write', async () => {
    const { api, caller } = hintsFixture(async () => false);
    const first = await api.brains.documents.content.write(keyedAppend);
    expect(first.hints).toHaveLength(1);
    caller.resourceAccess = {
      scope: 'documents',
      grantedDocumentIds: new Set([keyedAppend.documentId]),
      documentAccess: {
        assertRequestCurrent() {},
        requireDocument: async (documentId) => ({ documentId, assertCurrent() {} }),
      },
    };
    expect(await api.brains.documents.content.write(keyedAppend)).toEqual({ ...first, hints: [] });
  });

  test('an interrupted receipt returns a defined WRITE_OUTCOME_UNKNOWN error through the validated client', async () => {
    const ledger = createKeyedChangeLedger({
      list: () => [],
      put(_name, record) {
        if (record.state === 'answered') throw new Error('Receipt storage unavailable');
      },
      delete() {},
    });
    const { api } = hintsFixture(
      async () => false,
      undefined,
      createDocumentEditIdempotency({ ledger }),
    );
    const unknown = { code: 'WRITE_OUTCOME_UNKNOWN' };
    await expect(api.brains.documents.content.write(keyedAppend)).rejects.toMatchObject(unknown);
    await expect(api.brains.documents.content.write(keyedAppend)).rejects.toMatchObject(unknown);
  });

  test('an unavailable hint candidate leaves a successful append and its saved result intact', async () => {
    const { api, idForPath } = hintsFixture(async () => false);
    idForPath.mockImplementation((name) => {
      if (name === 'notes/README.md')
        throw operationProblem(404, 'document-not-found', 'Missing hub');
      return HINT_IDS.get(name);
    });
    const first = await api.brains.documents.content.write(keyedAppend);
    expect(first).toMatchObject({ etag: expect.any(String), hints: [] });
    idForPath.mockReset();
    expect(await api.brains.documents.content.write(keyedAppend)).toEqual(first);
  });

  test('a write still answers, without a hint, when the link index refuses the backlinks read as building', async () => {
    const { api, links } = hintsFixture(async () => {
      throw new LinkIndexBuildingError(45);
    });
    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: idOf('notes/orphan.md'),
      content: '# Orphan',
      mode: 'replace',
    });
    expect(links.hasBacklinks).toHaveBeenCalledWith('notes/orphan.md');
    expect(answer).toMatchObject({ document: { path: 'notes/orphan.md' }, brokenLinks: [] });
    expect(answer.hints).toEqual([]);
  });

  test('a patch answers no hint and never reads the link index', async () => {
    const { api, links } = hintsFixture(async () => false);
    const answer = await api.brains.documents.content.findReplace({
      brainId: 'local',
      documentId: idOf('notes/orphan.md'),
      find: 'Orphan',
      replace: 'Still an orphan',
    });
    expect(links.hasBacklinks).not.toHaveBeenCalled();
    expect(answer).not.toHaveProperty('hints');
  });

  test('a write whose hint lookup throws on a default gate still answers the committed write, without a hint', async () => {
    const { api, links } = hintsFixture(async () => {
      throw new Error('Link index is shutting down.');
    }, createWriteAdvisoryGate());
    const answer = await api.brains.documents.content.write({
      brainId: 'local',
      documentId: idOf('notes/orphan.md'),
      content: '# Orphan',
      mode: 'replace',
    });
    expect(links.hasBacklinks).toHaveBeenCalledWith('notes/orphan.md');
    expect(answer.document.path).toBe('notes/orphan.md');
    expect(answer.hints).toEqual([]);
  });

  test('a write whose link index misses the deadline answers without a hint, and the next write skips the lookup while it is overdue', async () => {
    const { api, links } = hintsFixture(
      () => new Promise(() => {}),
      createWriteAdvisoryGate({ deadlineMs: 20 }),
    );
    const write = (documentPath: string) =>
      api.brains.documents.content.write({
        brainId: 'local',
        documentId: idOf(documentPath),
        content: '# Orphan',
        mode: 'replace',
      });

    expect((await write('notes/orphan.md')).hints).toEqual([]);
    expect((await write('notes/linked.md')).hints).toEqual([]);

    expect(links.hasBacklinks).toHaveBeenCalledTimes(1);
  });
});
