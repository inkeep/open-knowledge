import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { operationProblem } from '../brain-operation-error.ts';
import { asCli } from '../connection-type.test-helper.ts';
import { getLogger } from '../logger.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { NotImplementedError } from '../storage/not-implemented-error.ts';
import type { HistoryListRequest } from '../storage/providers.ts';
import type { BrainPublicAuthorization } from './brain-authorization.ts';
import { createBrainDocumentsPublicApi } from './documents.ts';
import { createBrainNamespacePublicApi } from './namespace.ts';
import {
  type BrainVersionHistory,
  VersionHistoryRequestError,
  VersionHistoryUnavailableError,
  VersionHistoryUnsupportedError,
} from './version-history.ts';

const BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0brn1';

const ORIGIN = 'https://project.example';

afterEach(() => {
  setRuntimeLoggerFactory(getLogger);
});
const RESOLVED: BrainPublicAuthorization = {
  outcome: 'resolved',
  context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
};

const ALPHA_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0abcd';
const UNKNOWN_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0zzzz';
const DELETED_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0dead';
const UNWRITTEN_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0empt';

const VERSIONS = ['v-5', 'v-4', 'v-3', 'v-2', 'v-1'];

const ADA = { userId: 'usr_ada', name: 'Ada', image: null, email: 'ada@example.com' };

const V3_PERIOD: TimelineEntry = {
  version: 'v-3',
  previousVersion: 'v-1',
  startedAt: '2026-10-07T00:00:10.000Z',
  endedAt: '2026-10-07T00:00:30.000Z',
  rename: null,
  contributors: [
    { createdBy: ADA, actor: { name: 'claude-code' } },
    { createdBy: ADA, actor: null },
  ],
  summaries: ['Tightened the intro', 'Fixed a typo'],
};

function entry(version: string, extra: Partial<TimelineEntry> = {}): TimelineEntry {
  const older = VERSIONS[VERSIONS.indexOf(version) + 1];
  return {
    version,
    previousVersion: older ?? null,
    startedAt: '2026-10-07T00:00:00.000Z',
    endedAt: '2026-10-07T00:01:00.000Z',
    rename: null,
    contributors: [{ createdBy: ADA, actor: null }],
    summaries: [],
    ...extra,
  };
}

const ENTRIES = VERSIONS.map((version) => entry(version));

function held(docId: string | undefined): boolean {
  return docId === ALPHA_ID || docId === DELETED_ID || docId === UNWRITTEN_ID;
}

function pagedHistory(): BrainVersionHistory & { requests: HistoryListRequest[] } {
  const requests: HistoryListRequest[] = [];
  return {
    requests,
    async listHistory(request) {
      requests.push(request);
      if (!held(request.docId))
        return { entries: [], total: 0, hasMore: false, document: 'absent' };
      const kept = request.docId === UNWRITTEN_ID ? [] : ENTRIES;
      const entries = kept.slice(request.offset, request.offset + request.limit);
      return {
        entries,
        total: kept.length,
        hasMore: request.offset + entries.length < kept.length,
      };
    },
    async readVersionContent({ docId, version, withEntry }) {
      if (!held(docId)) return { ok: false, reason: 'not-found', document: 'absent' };
      return version === 'v-3' && (docId === ALPHA_ID || docId === DELETED_ID)
        ? {
            ok: true,
            version,
            content: `# ${docId === ALPHA_ID ? 'alpha' : 'gone'} at ${version}\n`,
            timestamp: '2026-10-07T00:00:30.000Z',
            ...(withEntry === true ? { entry: V3_PERIOD } : {}),
          }
        : { ok: false, reason: 'not-found' };
    },
  };
}

function documentsApi(options: {
  history?: BrainVersionHistory;
  authorize?: () => Promise<BrainPublicAuthorization>;
  content?: string;
  lifecycle?: { status: 'renamed' | 'deleted-upstream' | 'active'; reason: string } | null;
}) {
  const handler = createBrainDocumentsPublicApi({
    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    documents: {
      exists: (name) => name === 'alpha.md',
      readDoc: async (name) =>
        name === 'alpha.md'
          ? {
              ok: true,
              content: options.content ?? '---\ntitle: A\n---\n# One\n\n## Two\n',
              docExt: '.md',
              lifecycle: (options.lifecycle ?? null) as never,
            }
          : { ok: false, reason: 'not-found' },
    },
    registry: {
      list: () => [storedDocumentPath('alpha.md')],
      idForPath: (name) => (name === 'alpha.md' ? parseDocId(ALPHA_ID) : undefined),
      pathForId: (id) => (id === ALPHA_ID ? storedDocumentPath('alpha.md') : undefined),
      folderGraph: () => [],
    },
    documentItem: async (name) =>
      name === 'alpha.md'
        ? {
            kind: 'document',
            id: ALPHA_ID,
            path: 'alpha.md',
            title: 'A',
            documentType: 'markdown',
            size: 33,
            version: 'e1.1',
            executable: false,
            createdAt: '2026-10-07T00:00:00.000Z',
            updatedAt: '2026-10-07T00:00:00.000Z',
          }
        : undefined,
    ...(options.history === undefined ? {} : { history: options.history }),
    authorize: vi.fn(options.authorize ?? (async () => RESOLVED)),
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: ORIGIN,
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { handler, api };
}

describe('document versions on the public API', () => {
  test('pages the version history with an opaque cursor', async () => {
    const history = pagedHistory();
    const { api } = documentsApi({ history });
    const first = await api.brains.documents.versions.list({
      brainId: 'local',
      documentId: ALPHA_ID,
      limit: 2,
    });
    expect(first.items.map((item) => item.version)).toEqual(['v-5', 'v-4']);
    expect(first.items[0]).toEqual({
      brainId: BRAIN_ID,
      documentId: ALPHA_ID,
      version: 'v-5',
      previousVersion: 'v-4',
      startedAt: '2026-10-07T00:00:00.000Z',
      endedAt: '2026-10-07T00:01:00.000Z',
      rename: null,
      contributors: [{ createdBy: ADA, actor: null }],
      summaries: [],
    });
    expect(first.nextCursor).toEqual(expect.any(String));
    const rest = [];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await api.brains.documents.versions.list({
        brainId: 'local',
        documentId: ALPHA_ID,
        limit: 2,
        cursor,
      });
      rest.push(...page.items.map((item) => item.version));
      cursor = page.nextCursor;
    }
    expect(rest).toEqual(['v-3', 'v-2', 'v-1']);
    expect(history.requests.map(({ offset }) => offset)).toEqual([0, 2, 4]);
    await expect(
      api.brains.documents.versions.list({ brainId: 'local', documentId: ALPHA_ID, cursor: '!' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', defined: true });
  });

  test.each([1, 2])(
    'counts on every page, at limit %i, the versions a full cursor walk returns, and leaves count out unless asked',
    async (limit) => {
      const { api } = documentsApi({ history: pagedHistory() });
      const walk = async (includeTotalCount?: boolean) => {
        const pages = [];
        let cursor: string | undefined;
        do {
          const page = await api.brains.documents.versions.list({
            brainId: 'local',
            documentId: ALPHA_ID,
            limit,
            ...(includeTotalCount === undefined ? {} : { includeTotalCount }),
            ...(cursor === undefined ? {} : { cursor }),
          });
          pages.push(page);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        return pages;
      };

      const counted = await walk(true);
      expect(counted.flatMap((page) => page.items.map((item) => item.version))).toEqual(VERSIONS);
      expect(counted.map((page) => page.totalCount)).toEqual(counted.map(() => VERSIONS.length));
      for (const page of [...(await walk()), ...(await walk(false))])
        expect(page).not.toHaveProperty('totalCount');
    },
  );

  test('counts an empty history as zero', async () => {
    const { api } = documentsApi({ history: pagedHistory() });
    expect(
      await api.brains.documents.versions.list({
        brainId: 'local',
        documentId: UNWRITTEN_ID,
        includeTotalCount: true,
      }),
    ).toEqual({ items: [], nextCursor: null, totalCount: 0 });
  });

  test('reads the history of the document the ID names, 50 entries by default', async () => {
    const history = pagedHistory();
    const { api } = documentsApi({ history });
    await api.brains.documents.versions.list({ brainId: 'local', documentId: ALPHA_ID });
    expect(history.requests).toEqual([{ docId: ALPHA_ID, limit: 50, offset: 0 }]);
  });

  test('carries a rename entry with the names on each side of it', async () => {
    const renamed = entry('v-5', { rename: { from: 'old-alpha.md', to: 'alpha.md' } });
    const { api } = documentsApi({
      history: {
        ...pagedHistory(),
        async listHistory() {
          return { entries: [renamed], total: 1, hasMore: false };
        },
      },
    });
    const page = await api.brains.documents.versions.list({
      brainId: 'local',
      documentId: ALPHA_ID,
    });
    expect(page.items.map(({ rename }) => rename)).toEqual([
      { from: 'old-alpha.md', to: 'alpha.md' },
    ]);
  });

  test('can continue a page ending in a long version identifier', async () => {
    const versions = [entry('v'.repeat(200)), entry('older')];
    const { api } = documentsApi({
      history: {
        ...pagedHistory(),
        async listHistory({ offset, limit }) {
          return {
            entries: versions.slice(offset, offset + limit),
            total: versions.length,
            hasMore: offset + limit < versions.length,
          };
        },
      },
    });
    const query = { brainId: 'local', documentId: ALPHA_ID, limit: 1 };
    const first = await api.brains.documents.versions.list(query);
    expect(first.items.map(({ version }) => version)).toEqual([versions[0].version]);
    if (first.nextCursor === null) throw new Error('Expected another page');
    expect(first.nextCursor.length).toBeLessThanOrEqual(200);
    const last = await api.brains.documents.versions.list({ ...query, cursor: first.nextCursor });
    expect(last.items.map(({ version }) => version)).toEqual(['older']);
    expect(last.nextCursor).toBeNull();
  });

  test('ends the cursor chain when the history answers an empty page that says there is more', async () => {
    const listHistory = vi.fn<BrainVersionHistory['listHistory']>(async () => ({
      entries: [],
      total: 0,
      hasMore: true,
    }));
    const { api } = documentsApi({ history: { listHistory, readVersionContent: vi.fn() } });
    expect(
      await api.brains.documents.versions.list({ brainId: 'local', documentId: ALPHA_ID }),
    ).toEqual({ items: [], nextCursor: null });
  });

  test('continues by offset from a cursor issued before version cursors carried a position', async () => {
    const { api } = documentsApi({ history: pagedHistory() });
    const page = await api.brains.documents.versions.list({
      brainId: 'local',
      documentId: ALPHA_ID,
      cursor: btoa('2'),
    });
    expect(page.items.map(({ version }) => version)).toEqual(['v-3', 'v-2', 'v-1']);
    expect(page.nextCursor).toBeNull();
  });

  test.each(['-1', '01', '1e3'])(
    'refuses a cursor that decodes to %j before reading the history',
    async (decoded) => {
      const history = pagedHistory();
      const { api } = documentsApi({ history });
      await expect(
        api.brains.documents.versions.list({
          brainId: 'local',
          documentId: ALPHA_ID,
          cursor: btoa(decoded),
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid version page cursor' });
      expect(history.requests).toEqual([]);
    },
  );

  test.each([
    ['wip', 0],
    ['wip', 1, 'extra'],
    ['capture', 0, 12, 'invalid-id'],
    ['rename', 0, 12, '9223372036854775808'],
  ])('refuses an invalid history position before reading versions (%s)', async (...after) => {
    const history = pagedHistory();
    const { api } = documentsApi({ history });
    await expect(
      api.brains.documents.versions.list({
        brainId: 'local',
        documentId: ALPHA_ID,
        cursor: `v1.${btoa(JSON.stringify({ offset: 1, after }))}`,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid version page cursor' });
    expect(history.requests).toEqual([]);
  });

  test.each(['v1.%%%', `v1.${btoa('{"offset":1')}`])(
    'refuses the damaged version cursor %j before reading versions',
    async (cursor) => {
      const history = pagedHistory();
      const { api } = documentsApi({ history });
      await expect(
        api.brains.documents.versions.list({ brainId: 'local', documentId: ALPHA_ID, cursor }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid version page cursor' });
      expect(history.requests).toEqual([]);
    },
  );

  test('reads one version as the editing period that ends at it, with its contributors, summaries and content, and names a missing one', async () => {
    const { api, handler } = documentsApi({ history: pagedHistory() });
    expect(
      await api.brains.documents.versions.get({
        brainId: 'local',
        documentId: ALPHA_ID,
        version: 'v-3',
      }),
    ).toEqual({
      brainId: BRAIN_ID,
      documentId: ALPHA_ID,
      version: 'v-3',
      previousVersion: 'v-1',
      startedAt: '2026-10-07T00:00:10.000Z',
      endedAt: '2026-10-07T00:00:30.000Z',
      rename: null,
      contributors: [
        { createdBy: ADA, actor: { name: 'claude-code' } },
        { createdBy: ADA, actor: null },
      ],
      summaries: ['Tightened the intro', 'Fixed a typo'],
      content: '# alpha at v-3\n',
    });
    const missing = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_ID}/versions/v-9`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      defined: true,
      code: 'NOT_FOUND',
      message: 'Version not found',
      data: { resource: 'version', type: 'urn:openknowledge:error:version-not-found' },
    });
    const unsafe = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_ID}/versions/v%3A1`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(unsafe.status).toBe(400);
  });

  test('names the document as missing when no document has history under the ID, and keeps serving the history of a deleted one', async () => {
    const { api } = documentsApi({ history: pagedHistory() });
    const unknown = { brainId: 'local', documentId: UNKNOWN_ID };
    const notFoundDocument = { code: 'NOT_FOUND', data: { resource: 'document' } };
    await expect(api.brains.documents.versions.list(unknown)).rejects.toMatchObject(
      notFoundDocument,
    );
    await expect(
      api.brains.documents.versions.get({ ...unknown, version: 'v-3' }),
    ).rejects.toMatchObject(notFoundDocument);
    const deleted = { brainId: 'local', documentId: DELETED_ID };
    expect((await api.brains.documents.versions.list(deleted)).items).toHaveLength(ENTRIES.length);
    expect(await api.brains.documents.versions.get({ ...deleted, version: 'v-3' })).toMatchObject({
      content: '# gone at v-3\n',
    });
    await expect(
      api.brains.documents.versions.get({ ...deleted, version: 'v-9' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', data: { resource: 'version' } });
  });

  test('answers an empty history for a document that exists without versions, and names its missing versions', async () => {
    const { api } = documentsApi({ history: pagedHistory() });
    const unwritten = { brainId: 'local', documentId: UNWRITTEN_ID };
    expect(await api.brains.documents.versions.list(unwritten)).toMatchObject({ items: [] });
    await expect(
      api.brains.documents.versions.get({ ...unwritten, version: 'v-3' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', data: { resource: 'version' } });
  });

  test('ends a continued history read normally when the history exhausts its scan', async () => {
    const history = pagedHistory();
    const { api } = documentsApi({
      history: {
        ...history,
        async listHistory(request) {
          const page = await history.listHistory(request);
          return { ...page, hasMore: true };
        },
      },
    });
    const query = { brainId: 'local', documentId: ALPHA_ID, limit: ENTRIES.length };
    const first = await api.brains.documents.versions.list(query);
    expect(first.items.map(({ version }) => version)).toEqual(
      ENTRIES.map(({ version }) => version),
    );
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error('Expected a cursor for the saturated history');
    const last = await api.brains.documents.versions.list({ ...query, cursor });
    expect(last).toEqual({ items: [], nextCursor: null });
  });

  test('answers SERVICE_UNAVAILABLE, with retry guidance only while the repository is not ready', async () => {
    const failing = (cause: Error): BrainVersionHistory => ({
      listHistory: async () => {
        throw cause;
      },
      readVersionContent: async () => {
        throw cause;
      },
    });
    const hosts: [string, BrainVersionHistory | undefined, string | null][] = [
      ['no history store', undefined, null],
      [
        'an unimplemented store',
        failing(new NotImplementedError('historyStore', 'listHistory')),
        null,
      ],
      [
        'an unservable provider',
        failing(new VersionHistoryUnsupportedError('The configured provider cannot be served')),
        null,
      ],
      [
        'a repository that is not ready',
        failing(new VersionHistoryUnavailableError('Shadow repo not configured.')),
        '2',
      ],
    ];
    for (const [host, history, retryAfter] of hosts) {
      const { handler } = documentsApi(history === undefined ? {} : { history });
      for (const path of ['versions', 'versions/v-3']) {
        const response = await handler(
          new Request(`${ORIGIN}/v1/brains/local/documents/${ALPHA_ID}/${path}`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        );
        expect(response.status, `${host} ${path}`).toBe(503);
        expect(response.headers.get('retry-after'), `${host} ${path}`).toBe(retryAfter);
        expect(await response.json(), `${host} ${path}`).toMatchObject({
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
    }
  });

  test('logs a failed history read with its document, version and request', async () => {
    const logged: { name: string; level: string; data: unknown }[] = [];
    setRuntimeLoggerFactory((name) => ({
      error: (data) => logged.push({ name, level: 'error', data }),
      warn: (data) => logged.push({ name, level: 'warn', data }),
      info: (data) => logged.push({ name, level: 'info', data }),
      debug: () => {},
    }));
    const fault = new Error('git show failed');
    const { handler: documents } = documentsApi({
      history: {
        listHistory: async () => {
          throw fault;
        },
        readVersionContent: async () => {
          throw fault;
        },
      },
    });
    const reads = [
      [documents, `documents/${ALPHA_ID}/versions`, { docId: ALPHA_ID }],
      [documents, `documents/${ALPHA_ID}/versions/v-3`, { docId: ALPHA_ID, version: 'v-3' }],
    ] as const;
    for (const [handler, path, target] of reads) {
      logged.length = 0;
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/${path}`, {
          headers: { 'openknowledge-connection-type': 'cli', 'x-request-id': 'history-read-1' },
        }),
      );
      expect(response.status, path).toBe(500);
      expect(
        logged.filter(({ name }) => name === 'history'),
        path,
      ).toEqual([
        {
          name: 'history',
          level: 'error',
          data: { err: fault, requestId: 'history-read-1', ...target },
        },
      ]);
    }
  });

  test('turns a refused document name into BAD_REQUEST', async () => {
    for (const cause of [
      new VersionHistoryRequestError('Invalid document name.'),
      operationProblem(400, 'invalid-request', 'Invalid document name.'),
    ]) {
      const { api } = documentsApi({
        history: {
          listHistory: async () => {
            throw cause;
          },
          readVersionContent: vi.fn(),
        },
      });
      await expect(
        api.brains.documents.versions.list({ brainId: 'local', documentId: ALPHA_ID }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid document name.' });
    }
  });

  test('refuses callers the brain does not admit before reading history', async () => {
    const history = pagedHistory();
    const reads = vi.spyOn(history, 'listHistory');
    for (const [refusal, status] of [
      [{ outcome: 'anonymous', reason: 'no-credential' }, 401],
      [{ outcome: 'forbidden' }, 403],
    ] as const) {
      const { handler } = documentsApi({ history, authorize: async () => refusal });
      for (const path of [
        `${ALPHA_ID}/versions`,
        `${ALPHA_ID}/versions/v-3`,
        `${ALPHA_ID}/headings`,
      ]) {
        const response = await handler(
          new Request(`${ORIGIN}/v1/brains/local/documents/${path}`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        );
        expect(response.status, path).toBe(status);
      }
    }
    expect(reads).not.toHaveBeenCalled();
  });
});

describe('document headings on the public API', () => {
  const ALPHA_HEADINGS = {
    items: [
      { level: 1, text: 'One', slug: 'one' },
      { level: 2, text: 'Two', slug: 'two' },
    ],
    nextCursor: null,
  };

  test('lists headings from the current source', async () => {
    const { api } = documentsApi({});
    expect(
      await api.brains.documents.headings.list({ brainId: 'local', documentId: ALPHA_ID }),
    ).toEqual({
      ...ALPHA_HEADINGS,
      document: await api.brains.documents.get({ brainId: 'local', documentId: ALPHA_ID }),
    });
  });

  test('answers NOT_FOUND for a missing document', async () => {
    const { handler } = documentsApi({});
    const missing = await handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${UNKNOWN_ID}/headings`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      defined: true,
      code: 'NOT_FOUND',
      message: 'Document not found',
      data: { resource: 'document', type: 'urn:openknowledge:error:doc-not-found' },
    });
  });

  test.each(['renamed', 'deleted-upstream'] as const)(
    'lists headings for a readable document whose lifecycle map says %s',
    async (status) => {
      const { api } = documentsApi({ lifecycle: { status, reason: '' } });
      expect(
        await api.brains.documents.headings.list({ brainId: 'local', documentId: ALPHA_ID }),
      ).toEqual({
        ...ALPHA_HEADINGS,
        document: await api.brains.documents.get({ brainId: 'local', documentId: ALPHA_ID }),
      });
    },
  );
});

describe('namespace reads on the public API', () => {
  test('a host without a namespace listing serves no file listing routes', () => {
    expect(
      createBrainNamespacePublicApi({ projectId: 'local', authorize: async () => RESOLVED }),
    ).toBeUndefined();
  });
});
