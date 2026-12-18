import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { UploadCreateAnswerSchema } from '@inkeep/openknowledge-core/uploads';
import { implement, ORPCError } from '@orpc/server';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { brainOwnership } from '../../../../public-api/brain-ownership.ts';
import { createPublicApiPolicyHandler } from '../../../../public-api/handler.ts';
import { type RuntimeLoggerFactory, setRuntimeLoggerFactory } from '../../../../runtime-logger.ts';
import { connectInMemoryMcpClient } from '../../../client.test-helper.ts';
import { RESPONSE_BYTE_BUDGET } from '../../shared/budget.ts';
import type { BrainFileReads } from '../extras/read-asset.ts';
import type { HostedGeneratedTool } from '../tools/registry.ts';
import {
  type BrainHostBinding,
  generatedToolProcedures,
  registerGeneratedBrainTool,
} from './brain-host.ts';
import { inProcessBinding } from './in-process.ts';
import type { FederatedApiCall } from './types.ts';

const connections: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const asset = {
  path: 'img/a.png',
  assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
  contentType: 'image/png',
  size: 4,
  etag: 'etag',
  link: 'https://files.example.test/a',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const fileRead = {
  kind: 'asset',
  id: asset.assetId,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  path: asset.path,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  size: asset.size,
  contentType: asset.contentType,
  assetClass: 'png',
  mediaKind: 'image',
  sha256: null,
  etag: asset.etag,
  executable: false,
  status: 'complete',
  assetReason: null,
  link: asset.link,
  expiresAt: asset.expiresAt,
};

interface ContractProcedure {
  readonly '~orpc': { readonly inputSchemas?: StandardSchema | readonly StandardSchema[] };
}

interface StandardSchema {
  readonly '~standard': {
    validate(
      value: unknown,
    ): { readonly issues?: readonly unknown[] } | Promise<{ readonly issues?: readonly unknown[] }>;
  };
}

async function refuseInvalidInput(call: FederatedApiCall): Promise<void> {
  const procedure = call.path.reduce<unknown>(
    (node, segment) => (node as Record<string, unknown>)[segment],
    publicApiContract,
  ) as ContractProcedure;
  for (const schema of [procedure['~orpc'].inputSchemas ?? []].flat()) {
    const { issues } = await schema['~standard'].validate(call.input);
    if (issues !== undefined)
      throw new ORPCError('BAD_REQUEST', { message: 'Input validation failed', data: { issues } });
  }
}

function host(answer: (call: FederatedApiCall) => unknown, fileReads?: BrainFileReads) {
  const calls: FederatedApiCall[] = [];
  const bound: BrainHostBinding = {
    projectId: 'project-1',
    binding: {
      served: generatedToolProcedures(),
      call: async (call) => {
        calls.push(call);
        await refuseInvalidInput(call);
        return answer(call);
      },
    },
    ...(fileReads === undefined ? {} : { fileReads }),
  };
  return { calls, bound };
}

async function client(
  bound: BrainHostBinding | undefined,
  names: readonly HostedGeneratedTool[] = ['search', 'read_asset', 'properties'],
) {
  const connection = await connectInMemoryMcpClient((server) => {
    for (const name of names)
      registerGeneratedBrainTool(server, bound, name, new AbortController().signal);
  });
  connections.push(connection);
  return connection.client;
}

const bytes = (read: string): BrainFileReads => ({
  storedBytes: async (_assetId, version) =>
    version === undefined
      ? { kind: 'bytes', bytes: new TextEncoder().encode(read) }
      : { kind: 'gone' },
});

const PAGE_ID = '22222222-2222-4222-8222-222222222222';

test('a brain host serves search, read_asset and properties by calling its own /v1 for its own brain', async () => {
  const { calls, bound } = host((call) =>
    call.path.at(-1) === 'search'
      ? { items: [] }
      : { error: { code: 'not-checked', message: 'Not checked here.' } },
  );
  const mcp = await client(bound);
  expect((await mcp.listTools()).tools.map(({ name }) => name)).toEqual([
    'search',
    'read_asset',
    'properties',
  ]);
  await mcp.callTool({ name: 'search', arguments: { query: 'wine' } });
  await mcp.callTool({
    name: 'properties',
    arguments: { documentId: PAGE_ID, set: { title: 'A' } },
  });
  expect(calls.map(({ path, input }) => ({ path, input }))).toEqual([
    { path: ['brains', 'search'], input: { query: 'wine', limit: 20, brainId: 'project-1' } },
    {
      path: ['brains', 'documents', 'content', 'frontmatter', 'patch'],
      input: {
        documentId: PAGE_ID,
        set: { title: 'A' },
        idempotencyKey: expect.any(String),
        brainId: 'project-1',
      },
    },
  ]);
});

const filler = 'x'.repeat(1000);

const page = (index: number) => `notes/${index}`;
const pageRow = (index: number) => ({
  id: `doc_${String(index).padStart(26, '0')}`,
  path: `${page(index)}.md`,
  title: filler,
});
const linkAnswers = {
  list_backlinks: (count: number) => ({
    items: Array.from({ length: count }, (_, index) => ({ ...pageRow(index), anchor: null })),
    unindexedDocuments: [],
    unindexedDocumentCount: 0,
  }),
  list_forward: (count: number) => ({
    items: Array.from({ length: count }, (_, index) => ({
      kind: 'document',
      target: page(index),
      ...pageRow(index),
      anchor: null,
    })),
  }),
  list_dead: (count: number) => ({
    items: Array.from({ length: count }, (_, index) => ({
      target: page(index),
      sources: [{ id: 'doc_01m7p56r9wf3jtg6dpvx1etd73', path: 'guides/setup.md', title: filler }],
    })),
  }),
  list_orphans: (count: number) => ({
    items: Array.from({ length: count }, (_, index) => pageRow(index)),
  }),
  list_hubs: (count: number) => ({
    items: Array.from({ length: count }, (_, index) => ({
      kind: 'document',
      target: page(index),
      ...pageRow(index),
      count: count - index,
    })),
  }),
};

function limitOf(input: unknown): number | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const flat = (input as { limit?: unknown }).limit;
  const query = (input as { query?: { limit?: unknown } }).query?.limit;
  const limit = flat ?? query;
  return typeof limit === 'number' ? limit : undefined;
}

test.each([
  ['list_backlinks', { path: 'guides/setup.md' }],
  ['list_forward', { path: 'guides/setup.md' }],
  ['list_dead', {}],
  ['list_orphans', {}],
  ['list_hubs', {}],
] as const)(
  'links %s reads a page over 256 KiB again with only the entries that fit, so its nextCursor continues right after the last one returned',
  async (kind, fields) => {
    const answer400 = linkAnswers[kind](400);
    const full = {
      ...answer400,
      items: (answer400.items as Record<string, unknown>[]).map((item) =>
        'title' in item
          ? { ...item, title: 'x'.repeat(8_000) }
          : {
              ...item,
              sources: [{ source: 'guides/setup', title: 'x'.repeat(8_000), snippet: null }],
            },
      ),
    };
    const { bound, calls } = host((call) => {
      const limit = limitOf(call.input) ?? full.items.length;
      const items = full.items.slice(0, limit);
      return {
        ...full,
        items,
        nextCursor: limit < full.items.length ? `after-${items.length}` : null,
      };
    });
    const result = await (await client(bound, ['links'])).callTool({
      name: 'links',
      arguments: { op: { kind, ...fields } },
    });
    const answer = result.structuredContent as Record<string, unknown> & {
      omittedEntryCount?: number;
      nextCursor?: string | null;
    };
    const entries: unknown[] = full.items;
    const kept = answer.items as unknown[];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(entries.length);
    expect(answer.omittedEntryCount).toBeUndefined();
    expect(kept).toEqual(entries.slice(0, kept.length));
    expect(answer.nextCursor).toBe(`after-${kept.length}`);
    expect(calls.map((call) => limitOf(call.input))).toEqual([50, kept.length]);
    expect(Buffer.byteLength(JSON.stringify(kept), 'utf8')).toBeLessThanOrEqual(
      RESPONSE_BYTE_BUDGET,
    );
  },
);

test('links refuses a page whose first entry alone is over 256 KiB rather than skip it', async () => {
  const huge = {
    items: [
      {
        target: 'missing',
        sources: Array.from({ length: 3_000 }, (_, index) => ({
          source: page(index),
          title: filler,
          snippet: null,
        })),
      },
    ],
    nextCursor: 'after-1',
  };
  const { bound } = host(() => huge);
  const result = await (await client(bound, ['links'])).callTool({
    name: 'links',
    arguments: { op: { kind: 'list_dead' } },
  });
  expect(result.structuredContent).toMatchObject({ error: { code: 'output-too-large' } });
});

test('links returns a list inside the budget whole, with no omitted count', async () => {
  const { bound } = host(() => linkAnswers.list_orphans(3));
  const result = await (await client(bound, ['links'])).callTool({
    name: 'links',
    arguments: { op: { kind: 'list_orphans' } },
  });
  expect(result.structuredContent).toEqual(linkAnswers.list_orphans(3));
});

test('a brain host lists no generated tool it cannot reach', async () => {
  expect((await (await client(undefined)).listTools()).tools).toEqual([]);
});

test('a refusal from the host keeps the message the host gave', async () => {
  const { bound } = host(() => {
    throw new ORPCError('SERVICE_UNAVAILABLE', { message: 'Project search unavailable' });
  });
  const result = await (await client(bound)).callTool({
    name: 'search',
    arguments: { query: 'wine' },
  });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { message: 'Project search unavailable' },
  });
});

test('read_asset shows a small image, never for a document-scoped read, and refuses a version whose bytes are gone', async () => {
  const { bound } = host(
    (call) =>
      routeOf(call) === 'brains.assets.versions.get' ? { ...olderVersion, ...olderLink } : fileRead,
    bytes('png!'),
  );
  const mcp = await client(bound);
  const shown = await mcp.callTool({ name: 'read_asset', arguments: { path: 'img/a.png' } });
  expect(shown.content).toContainEqual({
    type: 'image',
    data: Buffer.from('png!').toString('base64'),
    mimeType: 'image/png',
  });
  const scoped = await mcp.callTool({
    name: 'read_asset',
    arguments: { path: 'img/a.png', documentId: '22222222-2222-4222-8222-222222222222' },
  });
  expect((scoped.content as { type: string }[]).map(({ type }) => type)).toEqual(['text']);
  const gone = await mcp.callTool({
    name: 'read_asset',
    arguments: { path: 'img/a.png', version: `aver_${'0'.repeat(26)}` },
  });
  expect(gone.structuredContent).toMatchObject({ error: { code: 'version-unreadable' } });
});

function routeOf(call: FederatedApiCall): string {
  return call.path.join('.');
}

test.each([
  { path: 'img/a.png' },
  { path: 'img/a.png', documentId: '22222222-2222-4222-8222-222222222222' },
  { reference: 'a.png', documentId: '22222222-2222-4222-8222-222222222222' },
])(
  'read_asset answers the file the brain server reads by path for %j with its assetId, not the id the server names it by',
  async (named) => {
    const { calls, bound } = host(() => fileRead);
    const read = await (await client(bound, ['read_asset'])).callTool({
      name: 'read_asset',
      arguments: named,
    });

    expect(calls.map(routeOf)).toEqual(['brains.assets.lookup']);
    expect(read.structuredContent).toEqual(asset);
  },
);

test('read_asset reads a file named by assetId through the by-ID route and answers it as a read by path does', async () => {
  const { calls, bound } = host(() => fileRead, bytes('png!'));
  const mcp = await client(bound, ['read_asset']);
  const byPath = await mcp.callTool({ name: 'read_asset', arguments: { path: 'img/a.png' } });
  const byId = await mcp.callTool({ name: 'read_asset', arguments: { assetId: asset.assetId } });

  expect(byId.structuredContent).toEqual(asset);
  expect(byId.content).toEqual(byPath.content);
  expect(calls.map(({ path, input }) => ({ path, input }))).toEqual([
    {
      path: ['brains', 'assets', 'lookup'],
      input: { path: 'img/a.png', includeDownloadLink: true, brainId: 'project-1' },
    },
    {
      path: ['brains', 'assets', 'get'],
      input: { assetId: asset.assetId, includeDownloadLink: true, brainId: 'project-1' },
    },
  ]);
});

const OLDER = `aver_${'1'.repeat(26)}`;

const olderVersion = {
  brainId: fileRead.brainId,
  assetId: asset.assetId,
  version: OLDER,
  name: 'a.png',
  etag: 'etag-older',
  size: 3,
  contentType: 'image/png',
  assetClass: 'png',
  source: 'upload',
  createdBy: null,
  actor: null,
  createdAt: new Date(0).toISOString(),
  current: false,
  restoredFrom: null,
};
const olderLink = {
  link: 'https://files.example.test/a-older',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const olderRead = {
  ...asset,
  size: olderVersion.size,
  etag: olderVersion.etag,
  ...olderLink,
};

test('read_asset keeps the link alone when the selected image has changed', async () => {
  const reads: Parameters<BrainFileReads['storedBytes']>[] = [];
  const { bound } = host(
    (call) =>
      routeOf(call) === 'brains.assets.versions.get' ? { ...olderVersion, ...olderLink } : fileRead,
    {
      storedBytes: async (...args) => {
        reads.push(args);
        return { kind: 'changed' };
      },
    },
  );
  const mcp = await client(bound, ['read_asset']);
  const read = await mcp.callTool({
    name: 'read_asset',
    arguments: { path: asset.path, version: OLDER },
  });
  expect(reads).toEqual([[asset.assetId, OLDER, { etag: olderVersion.etag, maxBytes: 102_400 }]]);
  expect(read.isError).toBeFalsy();
  expect(read.structuredContent).toEqual(olderRead);
  expect(read.content).toEqual([expect.objectContaining({ type: 'text' })]);
});

test('read_asset reads one version of a file named by path by reading the file by path, without the version, and then that version by ID, answering as a read by assetId does', async () => {
  const versionBytes: BrainFileReads = {
    storedBytes: async (assetId, version) =>
      assetId === asset.assetId && version === OLDER
        ? { kind: 'bytes', bytes: new TextEncoder().encode('old!') }
        : { kind: 'not-found' },
  };
  const { calls, bound } = host(
    (call) =>
      routeOf(call) === 'brains.assets.versions.get' ? { ...olderVersion, ...olderLink } : fileRead,
    versionBytes,
  );
  const mcp = await client(bound, ['read_asset']);
  const byPath = await mcp.callTool({
    name: 'read_asset',
    arguments: { path: asset.path, version: OLDER },
  });
  const byId = await mcp.callTool({
    name: 'read_asset',
    arguments: { assetId: asset.assetId, version: OLDER },
  });

  expect(byPath.structuredContent).toEqual(olderRead);
  expect(byPath.structuredContent).toEqual(byId.structuredContent);
  expect(byPath.content).toContainEqual({
    type: 'image',
    data: Buffer.from('old!').toString('base64'),
    mimeType: 'image/png',
  });
  expect(calls.slice(0, 2).map(({ path, input }) => ({ path, input }))).toEqual([
    {
      path: ['brains', 'assets', 'lookup'],
      input: { path: asset.path, includeDownloadLink: true, brainId: 'project-1' },
    },
    {
      path: ['brains', 'assets', 'versions', 'get'],
      input: {
        params: { brainId: 'project-1', assetId: asset.assetId, version: OLDER },
        query: { includeDownloadLink: true },
      },
    },
  ]);
});

test('read_asset reads one version of a file named by assetId by reading the file by ID for its path and then that version by ID, with the same answer fields and picture', async () => {
  const versionBytes: BrainFileReads = {
    storedBytes: async (assetId, version) =>
      assetId === asset.assetId && version === OLDER
        ? { kind: 'bytes', bytes: new TextEncoder().encode('old!') }
        : { kind: 'not-found' },
  };
  const { calls, bound } = host(
    (call) =>
      routeOf(call) === 'brains.assets.get' ? fileRead : { ...olderVersion, ...olderLink },
    versionBytes,
  );
  const read = await (await client(bound, ['read_asset'])).callTool({
    name: 'read_asset',
    arguments: { assetId: asset.assetId, version: OLDER },
  });

  expect(read.structuredContent).toEqual(olderRead);
  expect(read.content).toContainEqual({
    type: 'image',
    data: Buffer.from('old!').toString('base64'),
    mimeType: 'image/png',
  });
  expect(calls.map(({ path, input }) => ({ path, input }))).toEqual([
    {
      path: ['brains', 'assets', 'get'],
      input: { assetId: asset.assetId, includeDownloadLink: true, brainId: 'project-1' },
    },
    {
      path: ['brains', 'assets', 'versions', 'get'],
      input: {
        params: { brainId: 'project-1', assetId: asset.assetId, version: OLDER },
        query: { includeDownloadLink: true },
      },
    },
  ]);
});

function servedVersionReads(): BrainHostBinding {
  const contract = {
    brains: {
      assets: {
        get: publicApiContract.brains.assets.get,
        lookup: publicApiContract.brains.assets.lookup,
        versions: { get: publicApiContract.brains.assets.versions.get },
      },
    },
  };
  const os = implement(contract);
  const authorization = os.middleware(({ next }) => next());
  const owned = brainOwnership({ projectId: 'project-1' });
  const assetNotFound = () =>
    new ORPCError('NOT_FOUND', {
      message: 'This file does not exist',
      data: { type: 'urn:openknowledge:error:asset-not-found' },
    });
  const versionNotFound = () =>
    new ORPCError('NOT_FOUND', {
      message: 'This file has no version with that ID',
      data: { resource: 'version' },
    });
  const router = os.router({
    brains: {
      assets: {
        get: os
          .use(authorization)
          .use(owned)
          .brains.assets.get.handler(({ input }) => {
            if (input.assetId !== asset.assetId) throw assetNotFound();
            return fileRead;
          }),
        lookup: os
          .use(authorization)
          .use(owned)
          .brains.assets.lookup.handler(({ input }) => {
            if (input.path !== asset.path) throw assetNotFound();
            return { ...fileRead, id: `ast_${'7'.repeat(26)}` };
          }),
        versions: {
          get: os
            .use(authorization)
            .use(owned)
            .brains.assets.versions.get.handler(({ input }) => {
              if (input.params.assetId !== asset.assetId) throw assetNotFound();
              if (input.params.version !== OLDER) throw versionNotFound();
              return input.query?.includeDownloadLink === true
                ? { ...olderVersion, ...olderLink }
                : olderVersion;
            }),
        },
      },
    },
  });
  const api = createPublicApiPolicyHandler(router, { authorization });
  return {
    projectId: 'project-1',
    binding: inProcessBinding({
      host: async (request) =>
        (await api.handle(request, {})) ?? new Response(null, { status: 404 }),
      served: generatedToolProcedures(),
    }),
  };
}

test('read_asset by assetId answers a version the file does not have as the brain server does', async () => {
  const mcp = await client(servedVersionReads(), ['read_asset']);
  const read = await mcp.callTool({
    name: 'read_asset',
    arguments: { assetId: asset.assetId, version: `aver_${'2'.repeat(26)}` },
  });
  expect(read.structuredContent).toMatchObject({
    error: { code: 'version-not-found', retryable: false, data: { resource: 'version' } },
  });
});

test('read_asset by assetId answers a file ID the brain does not have as not found, without reading a version', async () => {
  const mcp = await client(servedVersionReads(), ['read_asset']);
  const read = await mcp.callTool({
    name: 'read_asset',
    arguments: { assetId: `ast_${'0'.repeat(26)}`, version: OLDER },
  });
  expect(read.structuredContent).toMatchObject({
    error: { code: 'asset-not-found', retryable: false },
  });
});

test.each(['.', '..'])(
  'read_asset refuses the version %s by assetId without calling the brain server',
  async (version) => {
    const { calls, bound } = host(() => fileRead);
    const mcp = await client(bound, ['read_asset']);
    const read = await mcp.callTool({
      name: 'read_asset',
      arguments: { assetId: asset.assetId, version },
    });
    expect(read.isError).toBe(true);
    expect(calls).toEqual([]);
  },
);

test.each(['.', '..'])(
  'versions get_asset reports %s as an invalid argument before calling the brain server',
  async (version) => {
    const { calls, bound } = host(() => fileRead);
    const mcp = await client(bound, ['versions']);

    const result = await mcp.callTool({
      name: 'versions',
      arguments: { op: { kind: 'get_asset', assetId: asset.assetId, version } },
    });

    expect(result.structuredContent).toMatchObject({
      error: { code: 'invalid-arguments', retryable: false },
    });
    expect(calls).toEqual([]);
  },
);

test('read_asset by assetId reads a version the file has through the brain server, though another file now has its old path', async () => {
  const mcp = await client(servedVersionReads(), ['read_asset']);
  const read = await mcp.callTool({
    name: 'read_asset',
    arguments: { assetId: asset.assetId, version: OLDER },
  });
  expect(read.structuredContent).toEqual(olderRead);
});

test('read_asset sends a file ID only to the routes that read by ID', async () => {
  const documentId = '22222222-2222-4222-8222-222222222222';
  const { calls, bound } = host((call) =>
    routeOf(call) === 'brains.assets.versions.get' ? { ...olderVersion, ...olderLink } : fileRead,
  );
  const mcp = await client(bound, ['read_asset']);
  const named = await mcp.callTool({ name: 'read_asset', arguments: { assetId: asset.assetId } });
  expect(named.structuredContent).toEqual(asset);
  await mcp.callTool({ name: 'read_asset', arguments: { reference: 'a.png', documentId } });
  await mcp.callTool({
    name: 'read_asset',
    arguments: { path: 'img/a.png', version: OLDER, documentId },
  });

  expect(calls.map(({ path, input }) => ({ route: path.join('.'), input }))).toEqual([
    {
      route: 'brains.assets.get',
      input: { assetId: asset.assetId, includeDownloadLink: true, brainId: 'project-1' },
    },
    {
      route: 'brains.assets.lookup',
      input: { reference: 'a.png', documentId, includeDownloadLink: true, brainId: 'project-1' },
    },
    {
      route: 'brains.assets.lookup',
      input: { path: 'img/a.png', documentId, includeDownloadLink: true, brainId: 'project-1' },
    },
    {
      route: 'brains.assets.versions.get',
      input: {
        params: { brainId: 'project-1', assetId: asset.assetId, version: OLDER },
        query: { includeDownloadLink: true },
      },
    },
  ]);
});

test('read_asset names a file by path or assetId, or with documentId by path or reference, as the guest read does', async () => {
  const documentId = '22222222-2222-4222-8222-222222222222';
  const { calls, bound } = host(() => fileRead);
  const mcp = await client(bound, ['read_asset']);
  const oneOfTwo = 'Give exactly one of path and assetId.';
  const referenceNeedsDocument =
    'reference requires documentId. Without documentId, name the file by path or assetId.';
  const notById =
    'With documentId, name the file by path or by the reference the document embeds it with. A brain member reads a file by assetId without documentId.';
  const refusals: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ reference: 'a.png' }, referenceNeedsDocument],
    [{ reference: 'a.png', path: 'img/a.png' }, referenceNeedsDocument],
    [{ assetId: asset.assetId, path: 'img/a.png' }, oneOfTwo],
    [{ version: OLDER }, oneOfTwo],
    [{ assetId: asset.assetId, documentId }, notById],
    [{ assetId: asset.assetId, reference: 'a.png', documentId }, notById],
    [{ documentId }, 'Give exactly one of path and reference.'],
  ];
  for (const [args, message] of refusals) {
    const refused = await mcp.callTool({ name: 'read_asset', arguments: args });
    expect(refused.structuredContent, JSON.stringify(args)).toEqual({
      error: { code: 'invalid-arguments', message, retryable: false },
    });
  }

  expect(calls).toEqual([]);
});

function declaredError(
  code: 'NOT_FOUND',
  data: Record<string, unknown>,
): ORPCError<string, unknown> {
  const error = new ORPCError(code, { message: 'Refused', data });
  error.defined = true;
  return error;
}

const unfinishedFile = {
  ...fileRead,
  contentType: null,
  sha256: null,
  etag: null,
  link: null,
  expiresAt: null,
};

test.each([
  [
    'still uploading',
    { code: 'asset-not-ready', retryable: true },
    () => ({ ...unfinishedFile, status: 'uploading' }),
  ],
  [
    'left unfinished',
    { code: 'asset-not-ready', retryable: false },
    () => ({ ...unfinishedFile, status: 'incomplete' }),
  ],
  [
    'in a state this build does not know',
    { code: 'asset-not-ready', retryable: true },
    () => ({ ...unfinishedFile, status: 'verifying' }),
  ],
  [
    'missing',
    { code: 'asset-not-found', retryable: false },
    () => {
      throw declaredError('NOT_FOUND', { type: 'urn:openknowledge:error:asset-not-found' });
    },
  ],
])(
  'read_asset answers a file %s by assetId exactly as by path',
  async (_state, refusal, answer) => {
    const { bound } = host(answer);
    const mcp = await client(bound, ['read_asset']);
    const byPath = await mcp.callTool({ name: 'read_asset', arguments: { path: 'img/a.png' } });
    const byId = await mcp.callTool({ name: 'read_asset', arguments: { assetId: asset.assetId } });

    expect(byPath.structuredContent).toMatchObject({ error: refusal });
    expect(byId.structuredContent).toEqual(byPath.structuredContent);
    expect(byId.isError).toBe(true);
  },
);

test('read_asset answers with the link alone when the image bytes cannot be read, and reads no bytes for other files', async () => {
  let reads = 0;
  const failing: BrainFileReads = {
    storedBytes: async () => {
      reads += 1;
      throw new Error('store down');
    },
  };
  const pdf = { ...fileRead, path: 'doc.pdf', contentType: 'application/pdf', mediaKind: 'pdf' };
  const { bound } = host(
    (call) => ((call.input as { path?: string }).path === 'doc.pdf' ? pdf : fileRead),
    failing,
  );
  const mcp = await client(bound);
  const unreadable = await mcp.callTool({ name: 'read_asset', arguments: { path: 'img/a.png' } });
  expect(unreadable.isError).toBeFalsy();
  expect((unreadable.content as { type: string }[]).map(({ type }) => type)).toEqual(['text']);
  expect(unreadable.structuredContent).toMatchObject({ link: asset.link });
  expect(reads).toBe(1);
  const other = await mcp.callTool({ name: 'read_asset', arguments: { path: 'doc.pdf' } });
  expect(other.structuredContent).toMatchObject({ path: 'doc.pdf', link: asset.link });
  expect(reads).toBe(1);
});

test.each([
  ['an internal fault', new ORPCError('INTERNAL_SERVER_ERROR', { message: 'The patch broke.' })],
  ['a timeout', new ORPCError('GATEWAY_TIMEOUT', { message: 'The patch ran out of time.' })],
])(
  'a property change that fails with %s tells the agent the page may already have changed',
  async (_name, thrown) => {
    const { bound } = host(() => {
      throw thrown;
    });
    const result = await (await client(bound)).callTool({
      name: 'properties',
      arguments: { documentId: PAGE_ID, set: { title: 'A' } },
    });
    const { error } = result.structuredContent as {
      error: { message: string; retryable: boolean };
    };
    expect(error.message).toContain(thrown.message);
    expect(error.message).toContain('The change may already have been applied');
    expect(error.retryable).toBe(false);
  },
);

test('a host fault that is not a route answer is logged with the call and names no Cloud API', async () => {
  const warnings: { name: string; data: unknown }[] = [];
  const quiet = () => {};
  const capture: RuntimeLoggerFactory = (name) => ({
    error: quiet,
    info: quiet,
    debug: quiet,
    warn: (data) => {
      warnings.push({ name, data });
    },
  });
  const previous = setRuntimeLoggerFactory(capture);
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const { bound } = host(() => {
    throw new TypeError('wiring broke');
  });
  const result = await (await client(bound)).callTool({
    name: 'search',
    arguments: { query: 'wine' },
  });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.structuredContent)).toContain('internal');
  expect(JSON.stringify(result.structuredContent)).not.toContain('Cloud');
  expect(warnings.map(({ data }) => data)).toContainEqual(
    expect.objectContaining({
      operation: 'search',
      route: 'brains.search',
      brainId: 'project-1',
      cause: expect.objectContaining({ name: 'TypeError', message: 'wiring broke' }),
    }),
  );
});

test('an unexpected server failure reaches the agent as internal with the reference the server logged', async () => {
  const logged: unknown[] = [];
  const quiet = () => {};
  const previous = setRuntimeLoggerFactory((name) => ({
    error: (data) => {
      if (name === 'public-api') logged.push(data);
    },
    info: quiet,
    debug: quiet,
    warn: quiet,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const os = implement({ brains: { search: publicApiContract.brains.search } });
  const authorization = os.middleware(({ next }) => next());
  const router = os.router({
    brains: {
      search: os
        .use(authorization)
        .use(brainOwnership({ projectId: 'project-1' }))
        .brains.search.handler(() => {
          throw new Error('the index file /var/ok/secret.db is corrupt');
        }),
    },
  });
  const api = createPublicApiPolicyHandler(router, { authorization });
  const bound: BrainHostBinding = {
    projectId: 'project-1',
    binding: inProcessBinding({
      host: async (request) =>
        (await api.handle(request, {})) ?? new Response(null, { status: 404 }),
      served: generatedToolProcedures(),
    }),
  };
  const result = await (await client(bound)).callTool({
    name: 'search',
    arguments: { query: 'wine' },
  });
  const { error } = result.structuredContent as {
    error: { code: string; message: string; reference?: string };
  };
  expect(logged).toHaveLength(1);
  const { requestId } = logged[0] as { requestId: string };
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(error).toMatchObject({ code: 'internal', reference: requestId });
  expect(error.message).toContain(requestId);
  expect(JSON.stringify(result)).not.toContain('secret.db');
});

test('a brain host offers brains with the ops it serves, and answers them from its own /v1', async () => {
  const brain = {
    kind: 'local',
    id: 'project-1',
    name: 'Wine notes',
    alias: 'wine',
    description: '',
    folder: '/Users/someone/wine',
  };
  const { calls, bound } = host(() => brain);
  const served: BrainHostBinding = {
    ...bound,
    binding: {
      ...bound.binding,
      served: new Set([
        ...generatedToolProcedures(),
        'brains.get',
        'brains.update',
        'brains.settings.get',
      ]),
    },
  };
  const mcp = await client(served, ['brains']);
  const { tools } = await mcp.listTools();
  const op = tools[0]?.inputSchema.properties?.op as
    | { readonly oneOf: readonly { readonly properties: { readonly kind: { const: string } } }[] }
    | undefined;
  expect(tools.map(({ name }) => name)).toEqual(['brains']);
  expect(op?.oneOf.map((branch) => branch.properties.kind.const)).toEqual(['get', 'update']);

  const read = await mcp.callTool({ name: 'brains', arguments: { op: { kind: 'get' } } });
  const renamed = await mcp.callTool({
    name: 'brains',
    arguments: { op: { kind: 'update', name: 'Wine notes' } },
  });
  const refused = await mcp.callTool({ name: 'brains', arguments: { op: { kind: 'create' } } });

  expect([read, renamed].map(({ structuredContent }) => structuredContent)).toEqual([brain, brain]);
  expect(refused.isError).toBe(true);
  expect(calls.map(({ path, input }) => ({ path, input }))).toEqual([
    { path: ['brains', 'get'], input: { brainId: 'project-1' } },
    { path: ['brains', 'update'], input: { brainId: 'project-1', name: 'Wine notes' } },
  ]);
});

test('a brain host that serves no brains op offers no brains tool', async () => {
  const { bound } = host(() => ({}));
  expect((await (await client(bound, ['brains'])).listTools()).tools).toEqual([]);
});

test('the upload tool hands an agent an upload whose status or reason a newer brain added, as the brain answered it', async () => {
  const uploadId = resourceIdFromUuid('upload', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e6f');
  const later = {
    id: uploadId,
    brainId: 'project-1',
    status: 'paused',
    reason: 'quota_reached',
    path: 'clip.png',
    name: 'clip.png',
    size: 3,
    mode: 'single',
    partSize: 3,
    partCount: 1,
    partsReceived: [],
    expiresAt: '2026-10-13T00:15:00.000Z',
    requestId: null,
    createdBy: { id: 'usr_1', name: 'Ada', image: null, email: '' },
    createdAt: '2026-10-13T00:00:00.000Z',
    result: null,
  };
  const { calls, bound } = host(() => later);
  const served: BrainHostBinding = {
    ...bound,
    binding: {
      ...bound.binding,
      served: new Set([...generatedToolProcedures(), 'brains.uploads.get']),
    },
  };
  const mcp = await client(served, ['upload']);

  const read = await mcp.callTool({ name: 'upload', arguments: { op: { kind: 'get', uploadId } } });

  expect(calls.map(({ path }) => path)).toEqual([['brains', 'uploads', 'get']]);
  expect(read.isError).toBeFalsy();
  expect(read.structuredContent).toEqual(later);
});

const SHA256 = 'ab'.repeat(32);

const { link: _link, expiresAt: _expiresAt, ...uploadedAsset } = fileRead;

const existingAssetAnswer = {
  kind: 'existing_asset',
  asset: uploadedAsset,
  uploadId: null,
  requestId: null,
  pageUrl: null,
};

function servingUploadCreate() {
  const { calls, bound } = host(() => existingAssetAnswer);
  const served: ProjectHostBinding = {
    ...bound,
    binding: {
      ...bound.binding,
      served: new Set([...generatedToolProcedures(), 'brains.uploads.create']),
    },
  };
  return { calls, served };
}

type JsonBranch = {
  readonly properties: Readonly<
    Record<string, { readonly const?: string; readonly oneOf?: readonly JsonBranch[] }>
  >;
  readonly required?: readonly string[];
};

test('the upload tool creates an upload for a new file or a replacement, and offers no other target', async () => {
  const { calls, served } = servingUploadCreate();
  expect(UploadCreateAnswerSchema.safeParse(existingAssetAnswer).success).toBe(true);
  const mcp = await client(served, ['upload']);
  const op = (await mcp.listTools()).tools[0]?.inputSchema.properties?.op as
    | { readonly oneOf: readonly JsonBranch[] }
    | undefined;
  const create = op?.oneOf.find((branch) => branch.properties.kind?.const === 'create');
  const targets = create?.properties.target?.oneOf ?? [];

  expect(Object.keys(create?.properties ?? {}).sort()).toEqual([
    'kind',
    'requestId',
    'sha256',
    'size',
    'target',
  ]);
  expect([...(create?.required ?? [])].sort()).toEqual(['kind', 'sha256', 'size', 'target']);
  expect(
    targets.map((target) => [target.properties.kind?.const, Object.keys(target.properties).sort()]),
  ).toEqual([
    ['new', ['folder', 'kind', 'name', 'parentDocumentPath', 'placement']],
    ['replace', ['assetId', 'ifMatch', 'kind']],
  ]);

  const newFile = { kind: 'new', name: 'a.png', folder: 'img' };
  const replacement = { kind: 'replace', assetId: asset.assetId, ifMatch: '"etag-1"' };
  const answers = [];
  for (const target of [newFile, replacement])
    answers.push(
      await mcp.callTool({
        name: 'upload',
        arguments: { op: { kind: 'create', target, size: 4, sha256: SHA256 } },
      }),
    );

  expect(answers.map(({ isError, structuredContent }) => [isError, structuredContent])).toEqual([
    [undefined, existingAssetAnswer],
    [undefined, existingAssetAnswer],
  ]);
  expect(calls.map(({ path, input }) => ({ path, input }))).toEqual(
    [newFile, replacement].map((target) => ({
      path: ['brains', 'uploads', 'create'],
      input: { brainId: 'project-1', target, size: 4, sha256: SHA256, descriptors: {} },
    })),
  );
});

test.each([
  [
    'the flat fields of the old create',
    { name: 'a.png', folder: 'img', placement: 'parent_dir' },
    'Invalid arguments for tool upload',
  ],
  [
    'a page beside the target',
    { target: { kind: 'new', name: 'a.png' }, parentDocumentPath: 'notes/plan.md' },
    'Invalid arguments for tool upload',
  ],
  [
    'a flat replacement beside the target',
    { target: { kind: 'new', name: 'a.png' }, replaceAssetId: asset.assetId, ifMatch: '"etag-1"' },
    'Invalid arguments for tool upload',
  ],
  [
    'a naming inside a new target',
    { target: { kind: 'new', name: 'a.png', naming: 'paste' } },
    'Invalid arguments for tool upload',
  ],
  [
    'a folder and a placement in a new target',
    { target: { kind: 'new', name: 'a.png', folder: 'img', placement: 'parent_dir' } },
    'Invalid arguments for tool upload: op.target.placement: folder names the destination, so it takes no placement',
  ],
  [
    'a skill companion target',
    { target: { kind: 'skill_file', name: 'a.png', folder: 'skills/x' } },
    'Invalid arguments for tool upload',
  ],
  [
    'a folder sync target',
    {
      target: {
        kind: 'folder_sync',
        name: 'a.png',
        operation: {
          bindingId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01',
          incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02',
          batchId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
          operationId: 'create-a',
        },
      },
    },
    'Invalid arguments for tool upload',
  ],
])(
  'the upload tool refuses a create with %s before calling the brain',
  async (_, fields, refusal) => {
    const { calls, served } = servingUploadCreate();
    const mcp = await client(served, ['upload']);

    const refused = await mcp.callTool({
      name: 'upload',
      arguments: { op: { kind: 'create', size: 4, sha256: SHA256, ...fields } },
    });

    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([{ type: 'text', text: expect.stringContaining(refusal) }]);
    expect(calls).toEqual([]);
  },
);

test.each([
  ['a new file', { kind: 'new', name: 'a.png', folder: 'img' }],
  ['a replacement', { kind: 'replace', assetId: asset.assetId, ifMatch: '"etag-1"' }],
])(
  'the upload tool refuses a create for %s without a sha256 before calling the brain',
  async (_, target) => {
    const { calls, served } = servingUploadCreate();
    const mcp = await client(served, ['upload']);

    const refused = await mcp.callTool({
      name: 'upload',
      arguments: { op: { kind: 'create', target, size: 4 } },
    });

    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('Invalid arguments for tool upload: op.sha256:'),
      },
    ]);
    expect(calls).toEqual([]);
  },
);
