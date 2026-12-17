import {
  brainRoleCapabilities,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { asCli } from '../connection-type.test-helper.ts';
import { type RuntimeLoggerFactory, setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { BrainCapacitySnapshot, BrainCapacityState } from '../storage/brain-capacity.ts';
import {
  type BrainSpaceCountedBreakdown,
  type BrainSpaceListPosition,
  type BrainSpaceListRequest,
  type BrainSpaceReader,
  type BrainUsageAsset,
  type BrainUsageDocument,
  spaceListPositionOf,
} from '../storage/brain-space-reader.ts';
import { type BrainPublicAuthorizer, localBrainAuthorizer } from './brain-authorization.ts';
import { createBrainUsagePublicApi } from './usage.ts';

const projectId = '12345678-1234-4234-8234-123456789012';
const SAMPLED_AT_MS = 1_700_000_000_000;
const SAMPLED_AT = '2023-11-14T22:13:20.000Z';
const LIMIT = 1_000_000;

const logged: { name: string; level: string; data: unknown }[] = [];
let previousFactory: RuntimeLoggerFactory;

beforeEach(() => {
  logged.length = 0;
  const record = (name: string, level: string) => (data: unknown) => {
    logged.push({ name, level, data });
  };
  previousFactory = setRuntimeLoggerFactory((name) => ({
    error: record(name, 'error'),
    warn: record(name, 'warn'),
    info: record(name, 'info'),
    debug: record(name, 'debug'),
  }));
});

afterEach(() => {
  setRuntimeLoggerFactory(previousFactory);
});

function shownLines() {
  return logged.filter(
    ({ data }) =>
      typeof data === 'object' &&
      data !== null &&
      'event' in data &&
      data.event === 'storage.capacity.shown',
  );
}

function snapshotAt(
  state: BrainCapacityState,
  bytes: number,
  limitBytes = LIMIT,
  sampledAt = SAMPLED_AT_MS,
): BrainCapacitySnapshot {
  return { bytes, limitBytes, ratio: bytes / limitBytes, state, sampledAt };
}

function capacityAt(state: BrainCapacityState, bytes: number, limitBytes = LIMIT) {
  const snapshot = snapshotAt(state, bytes, limitBytes);
  return { snapshot: () => snapshot };
}

interface ReaderCalls {
  measures: number;
  largest: ({ kind: 'documents' | 'assets' } & BrainSpaceListRequest)[];
  reads: string[];
}

function spaceReaderOf(
  measured: { capacity: BrainCapacitySnapshot; breakdown: BrainSpaceCountedBreakdown } = {
    capacity: snapshotAt('ok', 0),
    breakdown: { textBytes: 0, historyBytes: 0, trashBytes: 0 },
  },
  items: {
    documents?: readonly BrainUsageDocument[];
    assets?: readonly BrainUsageAsset[];
  } = {},
): BrainSpaceReader & { calls: ReaderCalls } {
  const calls: ReaderCalls = { measures: 0, largest: [], reads: [] };
  const documents = items.documents ?? [];
  const assets = items.assets ?? [];
  return {
    calls,
    async measure() {
      calls.measures += 1;
      return measured;
    },
    async largestDocuments(request) {
      calls.largest.push({ kind: 'documents', ...request });
      return pageOf(documents, request);
    },
    async largestAssets(request) {
      calls.largest.push({ kind: 'assets', ...request });
      return pageOf(assets, request);
    },
    async documentCount() {
      return documents.length;
    },
    async assetCount() {
      return assets.length;
    },
    async document(documentId) {
      calls.reads.push(documentId);
      return documents.find((document) => document.id === documentId);
    },
    async asset(assetId) {
      calls.reads.push(assetId);
      return assets.find((asset) => asset.id === assetId);
    },
  };
}

function largestFirst(a: BrainSpaceListPosition, b: BrainSpaceListPosition): number {
  return b.keptBytes - a.keptBytes || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function pageOf<Item extends BrainUsageDocument | BrainUsageAsset>(
  items: readonly Item[],
  { after, limit }: BrainSpaceListRequest,
): Item[] {
  return items
    .toSorted((a, b) => largestFirst(spaceListPositionOf(a), spaceListPositionOf(b)))
    .filter((item) => after === undefined || largestFirst(after, spaceListPositionOf(item)) < 0)
    .slice(0, limit);
}

function memberAuthorizer(canEdit: boolean, failure?: Error): BrainPublicAuthorizer {
  const role = canEdit ? 'editor' : 'viewer';
  return async () => ({
    outcome: 'resolved',
    context: { workspaceId: projectId, actor: { kind: 'principal', id: 'account-a' } },
    principal: { id: 'account-a', source: 'okcloud' },
    getAuthorization: async () => {
      if (failure !== undefined) throw failure;
      return {
        decision: {
          allowed: true,
          scope: 'project',
          authorizationRevision: '1',
          role,
          capabilities: {
            ...brainRoleCapabilities(role),
            canComment: true,
            canShare: false,
            canRename: false,
          },
        },
        workspaceReadOnly: false,
        assertCurrent: () => undefined,
      };
    },
  });
}

async function readUsage(serve: (request: Request) => Promise<Response>, id = projectId) {
  const response = await serve(
    new Request(`https://cloud.test/v1/brains/${id}/usage`, {
      headers: { 'openknowledge-connection-type': 'cli', 'x-request-id': 'req-usage-1' },
    }),
  );
  return { status: response.status, body: await response.json() };
}

test('a local brain answers ok with no limit fields', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    acceptLocalAlias: true,
    authorize: localBrainAuthorizer(projectId),
    capacity: capacityAt('ok', 123_904, Number.POSITIVE_INFINITY),
    spaceReader: spaceReaderOf(),
  });
  expect(await readUsage(serve, 'local')).toStrictEqual({
    status: 200,
    body: {
      state: 'ok',
      usedBytes: 123_904,
      sampledAt: SAMPLED_AT,
      stopBytes: null,
      warnAtBytes: null,
      resumeBelowBytes: null,
    },
  });
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'http://localhost',
    fetch: (url, init) => serve(new Request(url, asCli(init))),
  });
  expect(await client.brains.usage.get({ brainId: 'local' })).toStrictEqual({
    state: 'ok',
    usedBytes: 123_904,
    sampledAt: SAMPLED_AT,
    stopBytes: null,
    warnAtBytes: null,
    resumeBelowBytes: null,
  });
  expect(shownLines()).toEqual([]);
});

test('a near_full read by an editor answers the derived points and logs one shown line', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(true),
    capacity: capacityAt('critical', 860_000),
    spaceReader: spaceReaderOf(),
  });
  expect(await readUsage(serve)).toStrictEqual({
    status: 200,
    body: {
      state: 'near_full',
      usedBytes: 860_000,
      sampledAt: SAMPLED_AT,
      stopBytes: 950_000,
      warnAtBytes: 850_000,
      resumeBelowBytes: 820_000,
    },
  });
  expect(shownLines()).toEqual([
    {
      name: 'public-api.usage',
      level: 'info',
      data: {
        event: 'storage.capacity.shown',
        brainId: projectId,
        state: 'near_full',
        principalId: 'account-a',
        requestId: 'req-usage-1',
      },
    },
  ]);
});

test('a full read by an editor logs the full state', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(true),
    capacity: capacityAt('exhausted', 930_000),
    spaceReader: spaceReaderOf(),
  });
  const { body } = await readUsage(serve);
  expect(body).toMatchObject({ state: 'full', resumeBelowBytes: 920_000 });
  expect(shownLines().map(({ data }) => data)).toMatchObject([{ state: 'full' }]);
});

test('a viewer read at near_full answers and logs nothing', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(false),
    capacity: capacityAt('critical', 860_000),
    spaceReader: spaceReaderOf(),
  });
  expect((await readUsage(serve)).body).toMatchObject({ state: 'near_full' });
  expect(logged.filter(({ name }) => name === 'public-api.usage')).toEqual([]);
});

test('an ok read by an editor logs nothing', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(true),
    capacity: capacityAt('warn', 750_000),
    spaceReader: spaceReaderOf(),
  });
  expect((await readUsage(serve)).body).toStrictEqual({
    state: 'ok',
    usedBytes: 750_000,
    sampledAt: SAMPLED_AT,
    stopBytes: 950_000,
    warnAtBytes: 850_000,
    resumeBelowBytes: null,
  });
  expect(shownLines()).toEqual([]);
});

test('an unavailable authorization lookup still answers the read and logs a warning instead of a shown line', async () => {
  for (const failure of [
    new Error('authorization store unreachable'),
    new ORPCError('SERVICE_UNAVAILABLE', { message: 'Brain authorization unavailable' }),
  ]) {
    const serve = createBrainUsagePublicApi({
      projectId,
      authorize: memberAuthorizer(true, failure),
      capacity: capacityAt('exhausted', 930_000),
      spaceReader: spaceReaderOf(),
    });
    const { status, body } = await readUsage(serve);
    expect({ status, state: body.state }).toEqual({ status: 200, state: 'full' });
  }
  expect(shownLines()).toEqual([]);
  expect(logged.filter(({ level }) => level === 'warn')).toEqual([
    {
      name: 'public-api.usage',
      level: 'warn',
      data: { brainId: projectId, requestId: 'req-usage-1', cause: { name: 'Error' } },
    },
    {
      name: 'public-api.usage',
      level: 'warn',
      data: { brainId: projectId, requestId: 'req-usage-1', cause: { name: 'ORPCError' } },
    },
  ]);
});

test('another brain ID answers 404', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(true),
    capacity: capacityAt('ok', 1),
    spaceReader: spaceReaderOf(),
  });
  expect((await readUsage(serve, '87654321-4321-4321-8321-210987654321')).status).toBe(404);
});

async function getJson(serve: (request: Request) => Promise<Response>, path: string) {
  const response = await serve(
    new Request(`https://cloud.test/v1/brains/${projectId}${path}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
  );
  return { status: response.status, body: await response.json() };
}

test('a plain usage read answers the cached snapshot and never measures the breakdown', async () => {
  const reader = spaceReaderOf();
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(false),
    capacity: capacityAt('ok', 400_000),
    spaceReader: reader,
  });
  expect((await getJson(serve, '/usage')).body).toStrictEqual({
    state: 'ok',
    usedBytes: 400_000,
    sampledAt: SAMPLED_AT,
    stopBytes: 950_000,
    warnAtBytes: 850_000,
    resumeBelowBytes: null,
  });
  expect(reader.calls.measures).toBe(0);
});

test('includeBreakdown=true answers the reader measurement with its parts, the rest of usedBytes as otherBytes', async () => {
  const freshAt = SAMPLED_AT_MS + 60_000;
  const reader = spaceReaderOf({
    capacity: snapshotAt('critical', 870_000, LIMIT, freshAt),
    breakdown: { textBytes: 500_000, historyBytes: 300_000, trashBytes: 20_000 },
  });
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(false),
    capacity: capacityAt('ok', 400_000),
    spaceReader: reader,
  });
  expect(await getJson(serve, '/usage?includeBreakdown=true')).toStrictEqual({
    status: 200,
    body: {
      state: 'near_full',
      usedBytes: 870_000,
      sampledAt: new Date(freshAt).toISOString(),
      stopBytes: 950_000,
      warnAtBytes: 850_000,
      resumeBelowBytes: 820_000,
      breakdown: {
        textBytes: 500_000,
        historyBytes: 300_000,
        trashBytes: 20_000,
        otherBytes: 50_000,
      },
    },
  });
  expect(reader.calls.measures).toBe(1);
});

test('a breakdown whose parts outgrow the measured total answers otherBytes 0', async () => {
  const serve = createBrainUsagePublicApi({
    projectId,
    acceptLocalAlias: true,
    authorize: localBrainAuthorizer(projectId),
    capacity: capacityAt('ok', 1, Number.POSITIVE_INFINITY),
    spaceReader: spaceReaderOf({
      capacity: snapshotAt('ok', 1_000, Number.POSITIVE_INFINITY),
      breakdown: { textBytes: 600, historyBytes: 400, trashBytes: 100 },
    }),
  });
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'http://localhost',
    fetch: (url, init) => serve(new Request(url, asCli(init))),
  });
  expect(await client.brains.usage.get({ brainId: 'local', includeBreakdown: true })).toStrictEqual(
    {
      state: 'ok',
      usedBytes: 1_000,
      sampledAt: SAMPLED_AT,
      stopBytes: null,
      warnAtBytes: null,
      resumeBelowBytes: null,
      breakdown: { textBytes: 600, historyBytes: 400, trashBytes: 100, otherBytes: 0 },
    },
  );
});

test('includeBreakdown=false answers the totals alone, and the retired include=breakdown is refused', async () => {
  const reader = spaceReaderOf();
  const serve = createBrainUsagePublicApi({
    projectId,
    authorize: memberAuthorizer(false),
    capacity: capacityAt('ok', 1),
    spaceReader: reader,
  });
  expect(await getJson(serve, '/usage?includeBreakdown=false')).toStrictEqual({
    status: 200,
    body: {
      state: 'ok',
      usedBytes: 1,
      sampledAt: SAMPLED_AT,
      stopBytes: 950_000,
      warnAtBytes: 850_000,
      resumeBelowBytes: null,
    },
  });
  for (const query of ['include=breakdown', 'includeBreakdown=yes'])
    expect((await getJson(serve, `/usage?${query}`)).status, query).toBe(400);
  expect(reader.calls.measures).toBe(0);
});

const DOCUMENT = {
  id: 'doc_0123456789abcdefghjkmnpqrs',
  path: 'notes/plan.md',
  bytes: 900,
  historyBytes: 4_000,
  createdAt: '2026-11-02T08:00:00.000Z',
} satisfies BrainUsageDocument;

const ASSET = {
  id: '87654321-4321-4321-8321-210987654321',
  path: 'media/logo.png',
  bytes: 7,
  historyBytes: 3,
  createdAt: '2026-11-03T09:30:00.000Z',
} satisfies BrainUsageAsset;

function serveUsageItems(reader: BrainSpaceReader, brainId = projectId) {
  const serve = createBrainUsagePublicApi({
    projectId: brainId,
    authorize: memberAuthorizer(false),
    capacity: capacityAt('ok', 1),
    spaceReader: reader,
  });
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: (url, init) => serve(new Request(url, asCli(init))),
  });
  return { serve, client };
}

function documentOf(id: string, path: string, bytes: number, historyBytes: number) {
  return { ...DOCUMENT, id, path, bytes, historyBytes } satisfies BrainUsageDocument;
}

test('the usage lists answer one page of documents and uploaded files with their IDs, 50 by default, and no nextCursor on the last page', async () => {
  const filler = Array.from({ length: 60 }, (_, index) =>
    documentOf(`doc_${String(index).padStart(26, '0')}`, `filler/${index}.md`, 1, 0),
  );
  const { client } = serveUsageItems(
    spaceReaderOf(undefined, { documents: [DOCUMENT, ...filler], assets: [ASSET] }),
  );
  const first = await client.brains.usage.documents.list({ brainId: projectId });
  expect(first.items).toHaveLength(50);
  expect(first.items[0]).toStrictEqual(DOCUMENT);
  expect(first.nextCursor).toEqual(expect.any(String));
  expect(await client.brains.usage.assets.list({ brainId: projectId, limit: 100 })).toStrictEqual({
    items: [ASSET],
    nextCursor: null,
  });
});

test('paging a usage list with nextCursor reads every item once, largest first and by ID among equal sizes', async () => {
  const documents = [
    documentOf('doc_00000000000000000000000003', 'c.md', 10, 5),
    documentOf('doc_00000000000000000000000001', 'z.md', 10, 5),
    documentOf('doc_00000000000000000000000002', 'a.md', 15, 0),
    documentOf('doc_00000000000000000000000004', 'b.md', 40, 0),
    documentOf('doc_00000000000000000000000005', 'd.md', 1, 0),
  ];
  const { client } = serveUsageItems(spaceReaderOf(undefined, { documents }));
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await client.brains.usage.documents.list({ brainId: projectId, limit: 2, cursor });
    pages.push(page.items.map((item) => item.path));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined && pages.length < 10);
  expect(pages).toEqual([['b.md', 'z.md'], ['a.md', 'c.md'], ['d.md']]);
});

const COUNTED_DOCUMENTS = Array.from({ length: 5 }, (_, index) =>
  documentOf(`doc_${String(index).padStart(26, '0')}`, `d${index}.md`, 10 * (index + 1), 0),
);

const COUNTED_ASSETS = Array.from({ length: 4 }, (_, index) => ({
  ...ASSET,
  id: `00000000-0000-4000-8000-00000000000${index}`,
  path: `media/${index}.png`,
  bytes: index + 1,
}));

test.each(
  (['documents', 'assets'] as const).flatMap((kind) =>
    [2, 3].map((limit) => ({ kind, limit, matching: kind === 'documents' ? 5 : 4 })),
  ),
)(
  'the $kind list at limit $limit answers on every page the count the reader gives, and a walk lists that many',
  async ({ kind, limit, matching }) => {
    const { client } = serveUsageItems(
      spaceReaderOf(undefined, { documents: COUNTED_DOCUMENTS, assets: COUNTED_ASSETS }),
    );
    const counts: (number | undefined)[] = [];
    let listed = 0;
    let cursor: string | undefined;
    do {
      const request = { brainId: projectId, limit, cursor, includeTotalCount: true };
      const page =
        kind === 'documents'
          ? await client.brains.usage.documents.list(request)
          : await client.brains.usage.assets.list(request);
      counts.push(page.totalCount);
      listed += page.items.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(listed).toBe(matching);
    expect(counts.length).toBeGreaterThan(1);
    expect(counts).toEqual(counts.map(() => matching));
  },
);

test.each([{}, { includeTotalCount: false }])(
  'the usage lists carry no count when asked with %o',
  async (asked) => {
    const { client } = serveUsageItems(
      spaceReaderOf(undefined, { documents: COUNTED_DOCUMENTS, assets: COUNTED_ASSETS }),
    );
    const documents = await client.brains.usage.documents.list({ brainId: projectId, ...asked });
    const assets = await client.brains.usage.assets.list({ brainId: projectId, ...asked });
    expect([documents.items.length, assets.items.length]).toEqual([5, 4]);
    expect(documents).not.toHaveProperty('totalCount');
    expect(assets).not.toHaveProperty('totalCount');
  },
);

function encoded(value: unknown): string {
  return btoa(JSON.stringify(value));
}

test('a usage list answers 400, before any read, for a cursor that is malformed or that the other usage list or another brain handed out', async () => {
  const documents = [DOCUMENT, documentOf('doc_00000000000000000000000001', 'b.md', 1, 0)];
  const reader = spaceReaderOf(undefined, { documents });
  const { serve, client } = serveUsageItems(reader);
  const { nextCursor } = await client.brains.usage.documents.list({ brainId: projectId, limit: 1 });
  expect(nextCursor).toEqual(expect.any(String));
  const otherBrain = '87654321-4321-4321-8321-210987654321';
  const other = serveUsageItems(spaceReaderOf(undefined, { documents }), otherBrain);
  const fromOtherBrain = (
    await other.client.brains.usage.documents.list({ brainId: otherBrain, limit: 1 })
  ).nextCursor;
  expect(fromOtherBrain).toEqual(expect.any(String));
  const asked = reader.calls.largest.length;
  const malformed = [
    'not-a-cursor',
    encoded([4_900, DOCUMENT.id, projectId]),
    encoded(['documents', -1, DOCUMENT.id, projectId]),
    encoded(['documents', 1.5, DOCUMENT.id, projectId]),
    encoded(['documents', 4_900, '', projectId]),
    encoded(['documents', 4_900, DOCUMENT.id]),
    encoded({ keptBytes: 4_900, id: DOCUMENT.id, brain: projectId }),
    btoa(`["documents",4900,"doc_\xff","${projectId}"]`),
  ];
  const refused = [];
  for (const cursor of [...malformed, String(fromOtherBrain)])
    refused.push(
      (await getJson(serve, `/usage/documents?cursor=${encodeURIComponent(cursor)}`)).status,
    );
  refused.push(
    (await getJson(serve, `/usage/assets?cursor=${encodeURIComponent(String(nextCursor))}`)).status,
  );
  expect(refused).toEqual(Array(malformed.length + 2).fill(400));
  expect(reader.calls.largest).toHaveLength(asked);
});

test('the usage lists refuse a limit outside 1 to 100 and a kind, and the retired items route is gone', async () => {
  const reader = spaceReaderOf();
  const { serve } = serveUsageItems(reader);
  for (const list of ['documents', 'assets'])
    for (const query of ['limit=101', 'limit=0', 'kind=document'])
      expect((await getJson(serve, `/usage/${list}?${query}`)).status, `${list}?${query}`).toBe(
        400,
      );
  expect((await getJson(serve, '/usage/items?kind=document')).status).toBe(404);
  expect(reader.calls.largest).toEqual([]);
});

test('a document or uploaded file read by its ID answers it as its list shows it', async () => {
  const { client } = serveUsageItems(
    spaceReaderOf(undefined, { documents: [DOCUMENT], assets: [ASSET] }),
  );
  expect(
    await client.brains.usage.documents.get({
      brainId: projectId,
      documentId: DOCUMENT.id,
    }),
  ).toStrictEqual(DOCUMENT);
  expect(
    await client.brains.usage.assets.get({ brainId: projectId, assetId: ASSET.id }),
  ).toStrictEqual(ASSET);
});

test("an ID the brain does not have answers 404 naming the route's resource, whatever form the ID takes", async () => {
  const reader = spaceReaderOf();
  const { serve } = serveUsageItems(reader);
  const legacy = '12345678-1234-4234-8234-123456789999';
  const answers = [];
  for (const path of [
    '/usage/documents/doc_0123456789abcdefghjkmnpqrs',
    `/usage/documents/${legacy}`,
    '/usage/assets/ast_0123456789abcdefghjkmnpqrs',
    `/usage/assets/${legacy}`,
  ]) {
    const { status, body } = await getJson(serve, path);
    answers.push({ path, status, code: body.code, data: body.data });
  }
  const notFound = (resource: 'document' | 'asset', type: string) => ({
    status: 404,
    code: 'NOT_FOUND',
    data: { resource, type: `urn:openknowledge:error:${type}` },
  });
  expect(answers).toEqual([
    {
      path: '/usage/documents/doc_0123456789abcdefghjkmnpqrs',
      ...notFound('document', 'document-not-found'),
    },
    { path: `/usage/documents/${legacy}`, ...notFound('document', 'document-not-found') },
    {
      path: '/usage/assets/ast_0123456789abcdefghjkmnpqrs',
      ...notFound('asset', 'asset-not-found'),
    },
    { path: `/usage/assets/${legacy}`, ...notFound('asset', 'asset-not-found') },
  ]);
  expect(reader.calls.reads).toHaveLength(4);
});
