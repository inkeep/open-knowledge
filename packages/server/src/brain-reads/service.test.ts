import { createCompleteBrainReadClient } from '@inkeep/openknowledge-core/brain-reads';
import { createRouterClient } from '@orpc/server';
import { describe, expect, it } from 'vitest';
import { type BrainReadStore, BrainReadStoreError, createBrainReadService } from './index.ts';
import { createBrainReadRouter } from './rpc.ts';

function fixture(text = 'hello') {
  let revision = 'r1';
  let body = text;
  const version = { epoch: 'e', seq: 1 };
  const store: BrainReadStore = {
    catalog: async () => ({
      revision,
      entries: [{ kind: 'document', documentId: 'd', path: 'doc.md' }],
    }),
    read: async () => ({ status: 'ok', text: body, version }),
    metadata: async (ids) => ids.map((documentId) => ({ status: 'not-found', documentId })),
    candidates: async (input) => ({ revision, documentIds: input.documentIds }),
  };
  return {
    store,
    change: () => {
      revision = 'r2';
      body = 'changed';
    },
  };
}

const authorize = async () => {};

describe('brain read lifetime', () => {
  it.each(['x'.repeat(20_000), '\u0000"\\\n🙂α'.repeat(2_000)])(
    'streams all 32 document selectors with every event within the response bound and exact text',
    async (original) => {
      const f = fixture(original);
      const maxResponseBytes = 32 * 1024;
      const { service } = createBrainReadService(f.store, { authorize, maxResponseBytes });
      const documents = Array.from({ length: 32 }, (_, index) => ({ documentId: `d${index}` }));
      const texts = new Map<string, string>();
      for await (const event of await service.streamDocumentTexts({ documents })) {
        expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(maxResponseBytes);
        if (event.kind === 'chunk')
          texts.set(event.documentId, (texts.get(event.documentId) ?? '') + event.text);
      }
      expect([...texts.keys()]).toEqual(documents.map((document) => document.documentId));
      for (const text of texts.values()) expect(text).toBe(original);
    },
  );

  it('rejects foreign, consumed, expired and closed listing cursors', async () => {
    let now = 0;
    const f = fixture();
    f.store.catalog = async () => ({
      revision: 'r1',
      entries: [
        { kind: 'document', documentId: 'a', path: 'a.md' },
        { kind: 'document', documentId: 'b', path: 'b.md' },
      ],
    });
    const first = createBrainReadService(f.store, { authorize, now: () => now, lifetimeMs: 10 });
    const second = createBrainReadService(f.store, { authorize });
    const page = await first.service.listProjectEntries({ limit: 1 });
    if (!page.nextCursor) throw new Error('Expected cursor');
    const request = { cursor: page.nextCursor, limit: 1 };
    await expect(second.service.listProjectEntries(request)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await first.service.listProjectEntries(request);
    await expect(first.service.listProjectEntries(request)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    now = 10;
    await expect(first.service.getDocumentMetadata({ documentIds: ['d'] })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    second.close();
    await expect(second.service.getDocumentMetadata({ documentIds: ['d'] })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  it('rechecks authorization and cancellation after storage awaits', async () => {
    const f = fixture();
    const controller = new AbortController();
    f.store.read = async () => {
      controller.abort();
      return { status: 'ok', text: 'hello', version: { epoch: 'e', seq: 1 } };
    };
    const { service } = createBrainReadService(f.store, { authorize });
    await expect(
      service.readDocumentTexts(
        { documents: [{ documentId: 'd' }] },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    let permitted = true;
    const guarded = createBrainReadService(f.store, {
      authorize: async () => {
        if (!permitted) throw new Error('revoked');
      },
    });
    await guarded.service.getDocumentMetadata({ documentIds: ['d'] });
    permitted = false;
    await expect(guarded.service.getDocumentMetadata({ documentIds: ['d'] })).rejects.toThrow(
      'revoked',
    );
  });

  it('rejects acquisition and document budgets before returning retained content', async () => {
    const { service } = createBrainReadService(fixture('x'.repeat(20)).store, {
      authorize,
      maxDocumentBytes: 10,
      chunkBytes: 4,
    });
    await expect(
      service.readDocumentTexts({ documents: [{ documentId: 'd' }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    const aggregate = createBrainReadService(fixture('12345678').store, {
      authorize,
      maxReadBytes: 12,
      maxDocumentBytes: 12,
      chunkBytes: 4,
    });
    await aggregate.service.readDocumentTexts({ documents: [{ documentId: 'd' }] });
    await expect(
      aggregate.service.readDocumentTexts({ documents: [{ documentId: 'd' }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('binds listing cursors to their query and revision', async () => {
    const f = fixture();
    f.store.catalog = async () => ({
      revision: 'r1',
      entries: [
        { kind: 'document', documentId: 'a', path: 'a.md' },
        { kind: 'document', documentId: 'b', path: 'b.md' },
      ],
    });
    const { service } = createBrainReadService(f.store, { authorize });
    const page = await service.listProjectEntries({ limit: 1 });
    if (!page.nextCursor) throw new Error('Expected cursor');
    await expect(
      service.listProjectEntries({ cursor: page.nextCursor, limit: 2 }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    f.store.catalog = async () => ({ revision: 'r2', entries: [] });
    await expect(
      service.listProjectEntries({ cursor: page.nextCursor, limit: 1 }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
  it('bounds encoded output including escaped text and metadata', async () => {
    await expect(
      createBrainReadService(fixture('\u0000'.repeat(100)).store, {
        authorize,
        maxResponseBytes: 500,
      }).service.readDocumentTexts({ documents: [{ documentId: 'd' }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    const f = fixture();
    f.store.metadata = async () => [
      {
        status: 'ok',
        documentId: 'd',
        path: 'x'.repeat(2000),
        persistedVersion: null,
        mirror: null,
      },
    ];
    await expect(
      createBrainReadService(f.store, {
        authorize,
        maxResponseBytes: 1000,
      }).service.getDocumentMetadata({ documentIds: ['d'] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('returns actual mirror or persisted source for the explicit fallback policy', async () => {
    const f = fixture();
    f.store.read = async (request) =>
      request.source === 'mirror'
        ? { status: 'mirror-unavailable' }
        : { status: 'ok', text: 'persisted', version: { epoch: 'e', seq: 2 } };
    const { service } = createBrainReadService(f.store, { authorize });
    expect(
      (
        await service.readDocumentTexts({
          documents: [{ documentId: 'd', source: 'mirror-or-persisted' }],
        })
      ).documents,
    ).toEqual([expect.objectContaining({ status: 'ok', source: 'persisted', text: 'persisted' })]);
    f.store.read = async (request) => ({
      status: 'ok',
      text: request.source,
      version: { epoch: 'e', seq: 1 },
    });
    expect(
      (
        await service.readDocumentTexts({
          documents: [{ documentId: 'd', source: 'mirror-or-persisted' }],
        })
      ).documents,
    ).toEqual([expect.objectContaining({ status: 'ok', source: 'mirror', text: 'mirror' })]);
  });

  it('does not fall back from a missing document or operational mirror failure', async () => {
    const f = fixture();
    f.store.read = async (request) =>
      request.source === 'mirror'
        ? { status: 'not-found' }
        : { status: 'ok', text: 'incorrect fallback', version: { epoch: 'e', seq: 2 } };
    const { service } = createBrainReadService(f.store, { authorize });
    const request = { documents: [{ documentId: 'd', source: 'mirror-or-persisted' as const }] };
    expect((await service.readDocumentTexts(request)).documents).toEqual([
      { status: 'not-found', documentId: 'd' },
    ]);
    f.store.read = async (input) =>
      input.source === 'mirror'
        ? {
            status: 'version-unavailable',
            requestedVersion: { epoch: 'e', seq: 1 },
            currentVersion: null,
          }
        : { status: 'ok', text: 'incorrect fallback', version: { epoch: 'e', seq: 2 } };
    expect((await service.readDocumentTexts(request)).documents).toEqual([
      {
        status: 'version-unavailable',
        documentId: 'd',
        requestedVersion: { epoch: 'e', seq: 1 },
        currentVersion: null,
      },
    ]);
    f.store.read = async (input) => {
      if (input.source === 'mirror')
        throw new BrainReadStoreError('SERVICE_UNAVAILABLE', 'storage unavailable');
      return { status: 'ok', text: 'incorrect fallback', version: { epoch: 'e', seq: 2 } };
    };
    await expect(service.readDocumentTexts(request)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('checks cancellation between a missing mirror and persisted fallback', async () => {
    const f = fixture();
    const controller = new AbortController();
    let persistedReads = 0;
    f.store.read = async (request) => {
      if (request.source === 'mirror') {
        controller.abort();
        return { status: 'mirror-unavailable' };
      }
      persistedReads++;
      return { status: 'ok', text: 'persisted', version: { epoch: 'e', seq: 1 } };
    };
    const { service } = createBrainReadService(f.store, { authorize });
    await expect(
      service.readDocumentTexts(
        {
          documents: [{ documentId: 'd', source: 'mirror-or-persisted' }],
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(persistedReads).toBe(0);
  });

  it('can refuse oversized prefetches without retaining text while charging acquired bytes', async () => {
    const { service } = createBrainReadService(fixture('🙂🙂').store, {
      authorize,
      chunkBytes: 4,
      maxTokens: 1,
      maxReadBytes: 16,
      maxDocumentBytes: 16,
    });
    expect(
      (await service.readDocumentTexts({ documents: [{ documentId: 'd', maxBytes: 7 }] }))
        .documents,
    ).toEqual([{ status: 'too-large', documentId: 'd', totalBytes: 8 }]);
    const result = await service.readDocumentTexts({
      documents: [{ documentId: 'd', maxBytes: 8 }],
    });
    expect(result.documents[0]).toMatchObject({ status: 'ok', text: '🙂🙂' });
    await expect(
      service.readDocumentTexts({ documents: [{ documentId: 'd', maxBytes: 1 }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    const hardLimit = createBrainReadService(fixture('🙂🙂').store, {
      authorize,
      chunkBytes: 4,
      maxDocumentBytes: 4,
    });
    await expect(
      hardLimit.service.readDocumentTexts({ documents: [{ documentId: 'd', maxBytes: 1 }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('pages conservative candidates and rejects text changes on continuation', async () => {
    const f = fixture();
    f.store.catalog = async () => ({
      revision: 'r1',
      entries: [
        { kind: 'document', documentId: 'a', path: 'a.md' },
        { kind: 'document', documentId: 'b', path: 'b.md' },
      ],
    });
    const { service } = createBrainReadService(f.store, { authorize, maxTokens: 1 });
    const first = await service.findDocumentsPossiblyContainingText({ texts: ['hello'], limit: 1 });
    expect(first.documentIds).toEqual(['a']);
    expect(first.coverage).toBe('complete');
    if (!first.nextCursor) throw new Error('Expected cursor');
    await expect(
      service.findDocumentsPossiblyContainingText({
        texts: ['other'],
        limit: 1,
        cursor: first.nextCursor,
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(
      (
        await service.findDocumentsPossiblyContainingText({
          texts: ['hello'],
          limit: 1,
          cursor: first.nextCursor,
        })
      ).documentIds,
    ).toEqual(['b']);
  });
  it('keeps page ordering stable when a catalog returns the same revision in a different order', async () => {
    const f = fixture();
    let reverse = false;
    f.store.catalog = async () => {
      const entries = [
        { kind: 'document' as const, documentId: 'a', path: 'a.md' },
        { kind: 'document' as const, documentId: 'b', path: 'b.md' },
      ];
      return { revision: 'r1', entries: reverse ? entries.reverse() : entries };
    };
    const { service } = createBrainReadService(f.store, { authorize });
    const first = await service.listProjectEntries({ limit: 1 });
    expect(first.entries[0]).toMatchObject({ documentId: 'a' });
    if (!first.nextCursor) throw new Error('Expected cursor');
    reverse = true;
    const second = await service.listProjectEntries({ limit: 1, cursor: first.nextCursor });
    expect(second.entries[0]).toMatchObject({ documentId: 'b' });
  });
  it('charges encoded metadata output against the lifetime return budget', async () => {
    const expected = { documents: [{ status: 'not-found', documentId: 'd' }] };
    const bytes = Buffer.byteLength(JSON.stringify(expected));
    const { service } = createBrainReadService(fixture().store, {
      authorize,
      maxReturnedBytes: bytes * 2,
    });
    expect(await service.getDocumentMetadata({ documentIds: ['d'] })).toEqual(expected);
    expect(await service.getDocumentMetadata({ documentIds: ['d'] })).toEqual(expected);
    await expect(service.getDocumentMetadata({ documentIds: ['d'] })).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
    });
  });
  it.each(['list', 'candidates'] as const)(
    'consumes a %s cursor before awaiting storage',
    async (kind) => {
      const f = fixture();
      const catalog = {
        revision: 'r1',
        entries: [
          { kind: 'document' as const, documentId: 'a', path: 'a.md' },
          { kind: 'document' as const, documentId: 'b', path: 'b.md' },
        ],
      };
      f.store.catalog = async () => catalog;
      const { service } = createBrainReadService(f.store, { authorize });
      const list = (cursor?: string) =>
        kind === 'list'
          ? service.listProjectEntries({ limit: 1, cursor })
          : service.findDocumentsPossiblyContainingText({ texts: ['hello'], limit: 1, cursor });
      const first = await list();
      if (!first.nextCursor) throw new Error('Expected cursor');
      const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
      const { promise: reached, resolve: entered } = Promise.withResolvers<void>();
      f.store.catalog = async () => {
        entered();
        await blocked;
        return catalog;
      };
      const attempts = Promise.allSettled([list(first.nextCursor), list(first.nextCursor)]);
      await reached;
      release();
      const results = await attempts;
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
        { reason: { code: 'PRECONDITION_FAILED' } },
      ]);
    },
  );

  it('normalizes typed transient storage failures and preserves unknown exceptions', async () => {
    const f = fixture();
    f.store.read = async () => {
      throw new BrainReadStoreError('SERVICE_UNAVAILABLE', 'Storage is temporarily unavailable.');
    };
    const { service } = createBrainReadService(f.store, { authorize });
    await expect(
      service.readDocumentTexts({ documents: [{ documentId: 'd' }] }),
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Storage is temporarily unavailable.',
    });
    const unexpected = new Error('unexpected');
    f.store.read = async () => {
      throw unexpected;
    };
    await expect(service.readDocumentTexts({ documents: [{ documentId: 'd' }] })).rejects.toBe(
      unexpected,
    );
  });
  it('bounds retained candidate arrays across the lifetime', async () => {
    const f = fixture();
    const ids = ['a'.repeat(120), 'b'.repeat(120)];
    f.store.catalog = async () => ({
      revision: 'r1',
      entries: ids.map((documentId) => ({
        kind: 'document' as const,
        documentId,
        path: `${documentId}.md`,
      })),
    });
    const { service } = createBrainReadService(f.store, { authorize, maxRetainedBytes: 300 });
    await expect(
      service.findDocumentsPossiblyContainingText({ texts: ['x'], limit: 1 }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('bounds concurrent initial requests and pending work', async () => {
    const f = fixture('12345678');
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
    const { promise: reached, resolve: entered } = Promise.withResolvers<void>();
    f.store.read = async () => {
      entered();
      await blocked;
      return { status: 'ok', text: '12345678', version: { epoch: 'e', seq: 1 } };
    };
    const { service } = createBrainReadService(f.store, { authorize, maxPendingRequests: 2 });
    const request = { documents: [{ documentId: 'd' }] };
    const attempts = Promise.allSettled([
      service.readDocumentTexts(request),
      service.readDocumentTexts(request),
    ]);
    await reached;
    await expect(service.readDocumentTexts(request)).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
    });
    release();
    expect((await attempts).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('rejects oversized direct requests before reading storage', async () => {
    const f = fixture();
    let reads = 0;
    f.store.metadata = async () => {
      reads++;
      return [];
    };
    const { service } = createBrainReadService(f.store, { authorize, maxRequestBytes: 120 });
    await expect(
      service.getDocumentMetadata({ documentIds: ['x'.repeat(200)] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    expect(reads).toBe(0);
  });
});

describe('lazy document batches', () => {
  function counting(texts: Record<string, string>) {
    const reads: string[] = [];
    const prefetched: string[][] = [];
    const store: BrainReadStore = {
      catalog: async () => ({ revision: 'r1', entries: [] }),
      read: async (request) => {
        reads.push(request.documentId);
        const text = texts[request.documentId];
        return text === undefined
          ? { status: 'not-found' }
          : { status: 'ok', text, version: { epoch: 'e', seq: 1 } };
      },
      metadata: async (ids) => ids.map((documentId) => ({ status: 'not-found', documentId })),
      candidates: async (input) => ({ revision: 'r1', documentIds: input.documentIds }),
      prefetch: async (ids) => {
        prefetched.push(ids);
        return store;
      },
    };
    return { store, reads, prefetched };
  }

  it('refuses a batch once its loaded text cannot fit one response, and streams that batch', async () => {
    const big = 'x'.repeat(1536 * 1024);
    const f = counting({ a: big, b: big, c: 'small' });
    const { service } = createBrainReadService(f.store, { authorize });
    await expect(
      service.readDocumentTexts({
        documents: [{ documentId: 'a' }, { documentId: 'b' }, { documentId: 'c' }],
      }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    expect(f.reads).toEqual(['a']);
    expect(f.prefetched).toEqual([['a', 'b', 'c']]);
    const second = createBrainReadService(counting({ a: big, b: big, c: 'small' }).store, {
      authorize,
    });
    const assembled = await createCompleteBrainReadClient(
      createRouterClient(createBrainReadRouter(second.service)),
    ).readDocumentTexts({
      documents: [
        { documentId: 'a' },
        { documentId: 'b' },
        { documentId: 'c' },
        { documentId: 'z' },
      ],
    });
    expect(
      assembled.documents.map((document) =>
        document.status === 'ok' ? document.text : document.status,
      ),
    ).toEqual([big, big, 'small', 'not-found']);
  });

  it('reads every document of a call through the reader its prefetch returns', async () => {
    const text = (documentId: string) => ({
      status: 'ok' as const,
      text: `prefetched ${documentId}`,
      version: { epoch: 'e', seq: 1 },
    });
    const store: BrainReadStore = {
      catalog: async () => ({ revision: 'r1', entries: [] }),
      read: async () => {
        throw new Error('the store read bypassed the prefetched reader');
      },
      metadata: async (ids) => ids.map((documentId) => ({ status: 'not-found', documentId })),
      candidates: async (input) => ({ revision: 'r1', documentIds: input.documentIds }),
      prefetch: async () => ({ read: async (request) => text(request.documentId) }),
    };
    const { service } = createBrainReadService(store, { authorize });
    const documents = [{ documentId: 'a' }, { documentId: 'b' }];
    const direct = await service.readDocumentTexts({ documents });
    const streamed = await createCompleteBrainReadClient(
      createRouterClient(createBrainReadRouter(service)),
    ).readDocumentTexts({ documents });
    for (const response of [direct, streamed])
      expect(
        response.documents.map((document) => (document.status === 'ok' ? document.text : '')),
      ).toEqual(['prefetched a', 'prefetched b']);
  });

  it('keeps small documents together in one response', async () => {
    const f = counting({ a: 'one', b: 'two', c: 'three' });
    const { service } = createBrainReadService(f.store, { authorize });
    const response = await service.readDocumentTexts({
      documents: [{ documentId: 'a' }, { documentId: 'b' }, { documentId: 'c' }],
    });
    expect(response.documents.map((document) => document.status)).toEqual(['ok', 'ok', 'ok']);
    expect(f.reads).toEqual(['a', 'b', 'c']);
  });
});

describe('concurrent requests', () => {
  function gated() {
    const started: string[] = [];
    const waiting: (() => void)[] = [];
    const store: BrainReadStore = {
      catalog: async () => ({ revision: 'r1', entries: [] }),
      read: async (request) => {
        started.push(request.documentId);
        await new Promise<void>((resolve) => waiting.push(resolve));
        return {
          status: 'ok',
          text: `text ${request.documentId}`,
          version: { epoch: 'e', seq: 1 },
        };
      },
      metadata: async (ids) => ids.map((documentId) => ({ status: 'not-found', documentId })),
      candidates: async (input) => ({ revision: 'r1', documentIds: input.documentIds }),
    };
    const release = () => {
      for (const resolve of waiting.splice(0)) resolve();
    };
    return { store, started, release };
  }

  it('serves up to maxConcurrentRequests reads at once', async () => {
    const g = gated();
    const { service } = createBrainReadService(g.store, { authorize, maxConcurrentRequests: 2 });
    const reads = ['a', 'b', 'c'].map((documentId) =>
      service.readDocumentTexts({ documents: [{ documentId }] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(g.started).toEqual(['a', 'b']);
    g.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(g.started).toEqual(['a', 'b', 'c']);
    g.release();
    const results = await Promise.all(reads);
    expect(results.map((result) => result.documents[0]?.status)).toEqual(['ok', 'ok', 'ok']);
  });
});

describe('return budget', () => {
  it('reads a full default text budget even though encoding adds bytes', async () => {
    const line = `marker ${'0123456789'.repeat(12)}\n`;
    const text = line.repeat(Math.floor((4 * 1024 * 1024) / line.length));
    const store: BrainReadStore = {
      catalog: async () => ({ revision: 'r1', entries: [] }),
      read: async () => ({ status: 'ok', text, version: { epoch: 'e', seq: 1 } }),
      metadata: async (ids) => ids.map((documentId) => ({ status: 'not-found', documentId })),
      candidates: async (input) => ({ revision: 'r1', documentIds: input.documentIds }),
    };
    const { service } = createBrainReadService(store, { authorize });
    const reads = createCompleteBrainReadClient(createRouterClient(createBrainReadRouter(service)));
    let total = 0;
    for (let batch = 0; batch < 2; batch++) {
      const result = await reads.readDocumentTexts({
        documents: Array.from({ length: 8 }, (_, index) => ({ documentId: `d${batch}-${index}` })),
      });
      for (const document of result.documents) {
        if (document.status !== 'ok') throw new Error(`unexpected ${document.status}`);
        total += Buffer.byteLength(document.text);
      }
    }
    expect(total).toBeGreaterThan(63 * 1024 * 1024);
  });
});

describe('streamDocumentTexts', () => {
  function recording(texts: Record<string, string>) {
    const reads: string[] = [];
    const store: BrainReadStore = {
      catalog: async () => ({ revision: 'r1', entries: [] }),
      read: async (request) => {
        reads.push(request.documentId);
        const text = texts[request.documentId];
        return text === undefined
          ? { status: 'not-found' }
          : { status: 'ok', text, version: { epoch: 'e', seq: 1 } };
      },
      metadata: async (ids) => ids.map((documentId) => ({ status: 'not-found', documentId })),
      candidates: async (input) => ({ revision: 'r1', documentIds: input.documentIds }),
    };
    return { store, reads };
  }

  it('streams each document as begin, pieces and end, loading it only when reached', async () => {
    const f = recording({ a: 'first', b: 'x'.repeat(200 * 1024) });
    const { service } = createBrainReadService(f.store, { authorize, chunkBytes: 64 * 1024 });
    const events = await service.streamDocumentTexts({
      documents: [{ documentId: 'a' }, { documentId: 'z' }, { documentId: 'b' }],
    });
    const seen: string[] = [];
    for await (const event of events) {
      seen.push(
        `${event.kind}:${event.kind === 'result' ? event.document.status : event.documentId}`,
      );
      if (event.kind === 'end' && event.documentId === 'a') expect(f.reads).toEqual(['a']);
    }
    expect(seen).toEqual([
      'begin:a',
      'chunk:a',
      'end:a',
      'result:not-found',
      'begin:b',
      'chunk:b',
      'chunk:b',
      'chunk:b',
      'chunk:b',
      'end:b',
    ]);
  });

  it('stops loading and frees its slot when the reader stops early', async () => {
    const f = recording({ a: 'first', b: 'second', c: 'third' });
    const { service } = createBrainReadService(f.store, { authorize, maxConcurrentRequests: 1 });
    const events = await service.streamDocumentTexts({
      documents: [{ documentId: 'a' }, { documentId: 'b' }, { documentId: 'c' }],
    });
    for await (const event of events) if (event.kind === 'end') break;
    expect(f.reads).toEqual(['a']);
    const after = await service.readDocumentTexts({ documents: [{ documentId: 'c' }] });
    expect(after.documents[0]?.status).toBe('ok');
  });

  it('frees its slot when a stream is closed before its first pull', async () => {
    const f = recording({ a: 'first', c: 'third' });
    const { service } = createBrainReadService(f.store, {
      authorize,
      maxConcurrentRequests: 1,
      maxPendingRequests: 1,
    });
    const events = await service.streamDocumentTexts({ documents: [{ documentId: 'a' }] });
    await events.return(undefined);
    const after = await service.readDocumentTexts({ documents: [{ documentId: 'c' }] });
    expect(after.documents[0]?.status).toBe('ok');
    expect(f.reads).toEqual(['c']);
  });

  it('removes a queued request from the queue when its call aborts', async () => {
    const f = recording({ a: 'first', c: 'third' });
    const { service } = createBrainReadService(f.store, {
      authorize,
      maxConcurrentRequests: 1,
      maxPendingRequests: 2,
    });
    const held = await service.streamDocumentTexts({ documents: [{ documentId: 'a' }] });
    const controller = new AbortController();
    const queued = service.readDocumentTexts(
      { documents: [{ documentId: 'c' }] },
      { signal: controller.signal },
    );
    controller.abort();
    await expect(queued).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const next = service.readDocumentTexts({ documents: [{ documentId: 'c' }] });
    await held.return(undefined);
    expect((await next).documents[0]?.status).toBe('ok');
  });

  it('fails queued requests when the service closes', async () => {
    const f = recording({ a: 'first', c: 'third' });
    const { service, close } = createBrainReadService(f.store, {
      authorize,
      maxConcurrentRequests: 1,
    });
    await service.streamDocumentTexts({ documents: [{ documentId: 'a' }] });
    const queued = service.readDocumentTexts({ documents: [{ documentId: 'c' }] });
    close();
    await expect(queued).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(f.reads).toEqual([]);
  });

  it('stops a stream when permission is revoked between documents', async () => {
    const f = recording({ a: 'first', b: 'second' });
    let permitted = true;
    const revoked = new Error('revoked');
    const { service } = createBrainReadService(f.store, {
      authorize: async () => {
        if (!permitted) throw revoked;
      },
    });
    const events = await service.streamDocumentTexts({
      documents: [{ documentId: 'a' }, { documentId: 'b' }],
    });
    const seen: string[] = [];
    const consume = async () => {
      for await (const event of events) {
        seen.push(
          `${event.kind}:${event.kind === 'result' ? event.document.status : event.documentId}`,
        );
        if (event.kind === 'end') permitted = false;
      }
    };
    await expect(consume()).rejects.toBe(revoked);
    expect(seen).toEqual(['begin:a', 'chunk:a', 'end:a']);
  });

  it('ends the stream with the budget refusal', async () => {
    const f = recording({ a: 'x'.repeat(1024), b: 'y'.repeat(1024) });
    const { service } = createBrainReadService(f.store, {
      authorize,
      maxReadBytes: 1500,
      maxDocumentBytes: 1500,
    });
    const events = await service.streamDocumentTexts({
      documents: [{ documentId: 'a' }, { documentId: 'b' }],
    });
    const consume = async () => {
      for await (const _event of events);
    };
    await expect(consume()).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
  });

  it('collects through one stream call end to end', async () => {
    const f = recording({ a: 'first', b: 'x'.repeat(2 * 1024 * 1024) });
    const { service } = createBrainReadService(f.store, { authorize });
    const raw = createRouterClient(createBrainReadRouter(service));
    const calls: string[] = [];
    const counted = {
      listProjectEntries: raw.listProjectEntries,
      getDocumentMetadata: raw.getDocumentMetadata,
      findDocumentsPossiblyContainingText: raw.findDocumentsPossiblyContainingText,
      readDocumentTexts: (...args: Parameters<typeof raw.readDocumentTexts>) => {
        calls.push('readDocumentTexts');
        return raw.readDocumentTexts(...args);
      },
      streamDocumentTexts: (...args: Parameters<typeof raw.streamDocumentTexts>) => {
        calls.push('streamDocumentTexts');
        return raw.streamDocumentTexts(...args);
      },
    };
    const result = await createCompleteBrainReadClient(counted).readDocumentTexts({
      documents: [{ documentId: 'a' }, { documentId: 'b' }],
    });
    expect(
      result.documents.map((document) => document.status === 'ok' && document.text.length),
    ).toEqual([5, 2 * 1024 * 1024]);
    expect(calls).toEqual(['streamDocumentTexts']);
  });
});
