import {
  createBrainReadsClient,
  createCompleteBrainReadClient,
  GetDocumentMetadataInputSchema,
  StreamDocumentTextsInputSchema,
} from '@inkeep/openknowledge-core/brain-reads';
import { createRouterClient, ORPCError } from '@orpc/server';
import { expect, test, vi } from 'vitest';
import { type BrainReadStore, createBrainReadService } from './index.ts';
import {
  createBrainReadRouter,
  createBrainReadRouterClient,
  createBrainReadRpcHandler,
} from './rpc.ts';

const version = { epoch: 'saved-epoch', seq: 2 };

function store(): BrainReadStore {
  return {
    async catalog() {
      return {
        revision: 'catalog-1',
        entries: [{ kind: 'document', documentId: 'doc-a', path: 'a.md' }],
      };
    },
    async read() {
      return { status: 'ok', text: 'café 漢字', version };
    },
    async metadata() {
      return [
        {
          status: 'ok',
          documentId: 'doc-a',
          path: 'a.md',
          persistedVersion: version,
          mirror: null,
        },
      ];
    },
    async candidates({ documentIds, revision }) {
      return { revision, documentIds };
    },
  };
}

test('the four internal read operations agree through direct and fetch clients', async () => {
  const directScope = createBrainReadService(store(), { authorize: async () => {} });
  const remoteScope = createBrainReadService(store(), { authorize: async () => {} });
  const direct = createRouterClient(createBrainReadRouter(directScope.service));
  const handler = createBrainReadRpcHandler(remoteScope.service);
  const remote = createBrainReadsClient({
    url: 'http://internal/project-reads',
    fetch: async (url, init) => {
      const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
      return result.matched ? result.response : new Response(null, { status: 404 });
    },
  });
  const linkedScope = createBrainReadService(store(), { authorize: async () => {} });
  const linkedRaw = createRouterClient(createBrainReadRouter(linkedScope.service));
  const linked = createBrainReadsClient({
    link: {
      async call(path, input) {
        const method = path[0];
        if (
          path.length !== 1 ||
          !method ||
          ![
            'listProjectEntries',
            'readDocumentTexts',
            'streamDocumentTexts',
            'getDocumentMetadata',
            'findDocumentsPossiblyContainingText',
          ].includes(method)
        )
          throw new Error('invalid-test-method');
        return Reflect.apply(linkedRaw[method as keyof typeof linkedRaw], undefined, [input]);
      },
    },
  });
  try {
    expect(await linked.listProjectEntries({})).toEqual(await remote.listProjectEntries({}));
    expect(await remote.listProjectEntries({})).toEqual(await direct.listProjectEntries({}));
    const request = { documents: [{ documentId: 'doc-a' }] };
    expect(await linked.readDocumentTexts(request)).toEqual(
      await remote.readDocumentTexts(request),
    );
    expect(await linked.getDocumentMetadata({ documentIds: ['doc-a'] })).toEqual(
      await remote.getDocumentMetadata({ documentIds: ['doc-a'] }),
    );
    expect(await linked.findDocumentsPossiblyContainingText({ texts: ['café'] })).toEqual(
      await remote.findDocumentsPossiblyContainingText({ texts: ['café'] }),
    );
    expect(await remote.readDocumentTexts(request)).toEqual(
      await direct.readDocumentTexts(request),
    );
    expect(await remote.getDocumentMetadata({ documentIds: ['doc-a'] })).toEqual(
      await direct.getDocumentMetadata({ documentIds: ['doc-a'] }),
    );
    expect(await remote.findDocumentsPossiblyContainingText({ texts: ['café'] })).toEqual(
      await direct.findDocumentsPossiblyContainingText({ texts: ['café'] }),
    );
    remoteScope.close();
    await expect(remote.readDocumentTexts(request)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  } finally {
    directScope.close();
    remoteScope.close();
    linkedScope.close();
  }
});

test('an authorization refusal reaches the remote caller without exposing document text', async () => {
  const scope = createBrainReadService(store(), {
    authorize: async () => {
      throw new ORPCError('FORBIDDEN');
    },
  });
  const handler = createBrainReadRpcHandler(scope.service);
  const client = createBrainReadsClient({
    url: 'http://internal/project-reads',
    fetch: async (url, init) => {
      const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
      return result.matched ? result.response : new Response(null, { status: 404 });
    },
  });
  await expect(
    client.readDocumentTexts({ documents: [{ documentId: 'doc-a' }] }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  scope.close();
});

test('the client reads a large Unicode document through the same operation without exposing chunks', async () => {
  const text = 'café 漢字\n'.repeat(4000);
  const source = store();
  source.read = async () => ({ status: 'ok', text, version });
  const scope = createBrainReadService(source, { authorize: async () => {}, chunkBytes: 1024 });
  const directScope = createBrainReadService(source, {
    authorize: async () => {},
    chunkBytes: 1024,
  });
  const handler = createBrainReadRpcHandler(scope.service);
  const client = createBrainReadsClient({
    url: 'http://internal/project-reads',
    fetch: async (url, init) => {
      const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
      return result.matched ? result.response : new Response(null, { status: 404 });
    },
  });
  try {
    const answer = await client.readDocumentTexts({ documents: [{ documentId: 'doc-a' }] });
    const direct = createBrainReadRouterClient(directScope.service);
    expect(answer).toEqual(
      await direct.readDocumentTexts({ documents: [{ documentId: 'doc-a' }] }),
    );
    expect(answer.documents).toEqual([
      expect.objectContaining({
        status: 'ok',
        text,
        version,
      }),
    ]);
  } finally {
    scope.close();
    directScope.close();
  }
});

test('the client refuses corrupted text instead of returning an unchecked document', async () => {
  const scope = createBrainReadService(store(), { authorize: async () => {} });
  const handler = createBrainReadRpcHandler(scope.service);
  let corrupt = false;
  const client = createBrainReadsClient({
    url: 'http://internal/project-reads',
    fetch: async (url, init) => {
      const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
      if (!result.matched) return new Response(null, { status: 404 });
      if (!corrupt) return result.response;
      const body = await result.response.text();
      expect(body).toContain('café 漢字');
      return new Response(body.replace('café 漢字', 'changed'), {
        headers: result.response.headers,
      });
    },
  });
  try {
    const input = { documents: [{ documentId: 'doc-a' }] };
    expect(
      (await createCompleteBrainReadClient(client).readDocumentTexts(input)).documents[0],
    ).toMatchObject({
      status: 'ok',
      text: 'café 漢字',
    });
    corrupt = true;
    await expect(
      createCompleteBrainReadClient(client).readDocumentTexts(input),
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  } finally {
    scope.close();
  }
});

test('the client bounds encoded response bytes before decoding a response', async () => {
  const scope = createBrainReadService(store(), { authorize: async () => {} });
  const handler = createBrainReadRpcHandler(scope.service);
  const send = async (url: string, init: RequestInit) => {
    const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
    return result.matched ? result.response : new Response(null, { status: 404 });
  };
  try {
    const input = { documents: [{ documentId: 'doc-a' }] };
    const normal = createBrainReadsClient({ url: 'http://internal/project-reads', fetch: send });
    expect((await normal.readDocumentTexts(input)).documents[0]).toMatchObject({ status: 'ok' });
    const bounded = createBrainReadsClient({
      url: 'http://internal/project-reads',
      fetch: send,
      maxResponseBytes: 32,
    });
    await expect(bounded.readDocumentTexts(input)).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
    });
  } finally {
    scope.close();
  }
});

test.each([
  { name: 'HTTP', transport: 'fetch' as const },
  { name: 'raw link', transport: 'link' as const },
])('the $name client bounds a non-streamed response', async ({ transport }) => {
  const scope = createBrainReadService(store(), { authorize: async () => {} });
  const handler = createBrainReadRpcHandler(scope.service);
  const raw = createRouterClient(createBrainReadRouter(scope.service));
  const client = (maxResponseBytes?: number) =>
    transport === 'fetch'
      ? createBrainReadsClient({
          url: 'http://internal/project-reads',
          fetch: async (url, init) => {
            const result = await handler.handle(new Request(url, init), {
              prefix: '/project-reads',
            });
            return result.matched ? result.response : new Response(null, { status: 404 });
          },
          maxResponseBytes,
        })
      : createBrainReadsClient({
          link: {
            call: async (path, input) => {
              expect(path).toEqual(['getDocumentMetadata']);
              return raw.getDocumentMetadata(GetDocumentMetadataInputSchema.parse(input));
            },
          },
          maxResponseBytes,
        });
  try {
    const input = { documentIds: ['doc-a'] };
    expect((await client().getDocumentMetadata(input)).documents[0]).toMatchObject({
      status: 'ok',
    });
    await expect(client(32).getDocumentMetadata(input)).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
    });
  } finally {
    scope.close();
  }
});

test('composing complete read clients validates each fresh response once and retains stricter limits', async () => {
  const source = store();
  const scope = createBrainReadService(source, { authorize: async () => {} });
  const handler = createBrainReadRpcHandler(scope.service);
  const client = createBrainReadsClient({
    url: 'http://internal/project-reads',
    fetch: async (url, init) => {
      const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
      return result.matched ? result.response : new Response(null, { status: 404 });
    },
  });
  const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
  try {
    const complete = createCompleteBrainReadClient(client);
    const input = { documents: [{ documentId: 'doc-a' }] };
    expect((await complete.readDocumentTexts(input)).documents[0]).toMatchObject({
      status: 'ok',
      text: 'café 漢字',
      version,
    });
    expect(digest).toHaveBeenCalledTimes(1);
    source.read = async () => ({ status: 'ok', text: 'updated', version: { ...version, seq: 3 } });
    expect((await complete.readDocumentTexts(input)).documents[0]).toMatchObject({
      status: 'ok',
      text: 'updated',
      version: { ...version, seq: 3 },
    });
    expect(digest).toHaveBeenCalledTimes(2);
    const bounded = createCompleteBrainReadClient(complete, { maxAssembledBytes: 4 });
    await expect(bounded.readDocumentTexts(input)).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
    });
    const relaxed = createCompleteBrainReadClient(bounded, { maxAssembledBytes: 1024 });
    await expect(relaxed.readDocumentTexts(input)).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
    });
  } finally {
    digest.mockRestore();
    scope.close();
  }
});

test('a composed complete client preserves cancellation during a streamed read', async () => {
  const source = store();
  source.read = async () => ({ status: 'ok', text: 'café 漢字'.repeat(100), version });
  const scope = createBrainReadService(source, { authorize: async () => {}, chunkBytes: 16 });
  const handler = createBrainReadRpcHandler(scope.service);
  const controller = new AbortController();
  const reason = new Error('caller stopped');
  let responses = 0;
  const client = createCompleteBrainReadClient(
    createBrainReadsClient({
      url: 'http://internal/project-reads',
      fetch: async (url, init) => {
        const result = await handler.handle(new Request(url, init), { prefix: '/project-reads' });
        responses += 1;
        if (responses === 1) controller.abort(reason);
        return result.matched ? result.response : new Response(null, { status: 404 });
      },
    }),
  );
  try {
    await expect(
      client.readDocumentTexts(
        { documents: [{ documentId: 'doc-a' }] },
        { signal: controller.signal },
      ),
    ).rejects.toThrow(reason);
    expect(responses).toBe(1);
  } finally {
    scope.close();
  }
});

test('the shared client accepts a raw contract link without an HTTP envelope', async () => {
  const scope = createBrainReadService(store(), { authorize: async () => {}, chunkBytes: 4 });
  const raw = createRouterClient(createBrainReadRouter(scope.service));
  const client = createBrainReadsClient({
    link: {
      call: async (_path, input) =>
        raw.streamDocumentTexts(StreamDocumentTextsInputSchema.parse(input)),
    },
  });
  try {
    expect(
      (await client.readDocumentTexts({ documents: [{ documentId: 'doc-a', version }] }))
        .documents[0],
    ).toMatchObject({
      status: 'ok',
      text: 'café 漢字',
      version,
    });
  } finally {
    scope.close();
  }
});

function linkedReader(
  options: {
    maxResponseBytes?: number;
    maxAssembledBytes?: number;
    transform?: (output: unknown) => unknown;
    afterRead?: () => void;
  } = {},
) {
  const source = store();
  const scope = createBrainReadService(source, { authorize: async () => {}, chunkBytes: 4 });
  const raw = createRouterClient(createBrainReadRouter(scope.service));
  let calls = 0;
  const client = createBrainReadsClient({
    ...options,
    link: {
      async call(_path, input) {
        calls += 1;
        const events = await raw.streamDocumentTexts(StreamDocumentTextsInputSchema.parse(input));
        options.afterRead?.();
        return (async function* () {
          for await (const event of events)
            yield options.transform ? options.transform(event) : event;
        })();
      },
    },
  });
  return { source, scope, client, calls: () => calls };
}

test('a raw link rejects invalid input before transport', async () => {
  const fixture = linkedReader();
  try {
    await expect(fixture.client.readDocumentTexts({ documents: [] })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(fixture.calls()).toBe(0);
  } finally {
    fixture.scope.close();
  }
});

test.each([
  {
    name: 'malformed output',
    transform: () => ({}),
    code: 'ASYNC_ITERATOR_OBJECT_VALIDATION_FAILED',
  },
  {
    name: 'valid-schema text corruption',
    transform: (output: unknown) => JSON.parse(JSON.stringify(output).replace('caf', 'xxx')),
    code: 'BAD_GATEWAY',
  },
])('a raw link rejects $name', async ({ transform, code }) => {
  const fixture = linkedReader({ transform });
  try {
    await expect(
      fixture.client.readDocumentTexts({ documents: [{ documentId: 'doc-a' }] }),
    ).rejects.toMatchObject({ code });
    expect(fixture.calls()).toBeGreaterThan(0);
  } finally {
    fixture.scope.close();
  }
});

test.each([
  { name: 'response', maxResponseBytes: 4 },
  { name: 'assembly', maxAssembledBytes: 4 },
])('a raw link preserves the client $name byte limit', async (options) => {
  const fixture = linkedReader(options);
  try {
    await expect(
      fixture.client.readDocumentTexts({ documents: [{ documentId: 'doc-a' }] }),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    expect(fixture.calls()).toBe(1);
  } finally {
    fixture.scope.close();
  }
});

test('a raw link preserves cancellation after the read call returns', async () => {
  const controller = new AbortController();
  const fixture = linkedReader({ afterRead: () => controller.abort(new Error('stopped')) });
  try {
    await expect(
      fixture.client.readDocumentTexts(
        { documents: [{ documentId: 'doc-a' }] },
        { signal: controller.signal },
      ),
    ).rejects.toThrow('stopped');
    expect(fixture.calls()).toBe(1);
  } finally {
    fixture.scope.close();
  }
});

test('a raw link preserves defined service refusals', async () => {
  const fixture = linkedReader();
  fixture.scope.close();
  await expect(
    fixture.client.readDocumentTexts({ documents: [{ documentId: 'doc-a' }] }),
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', defined: true });
});

test('a raw link reads fresh heads and avoids repeated complete-client validation', async () => {
  const fixture = linkedReader();
  const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
  try {
    const client = createCompleteBrainReadClient(fixture.client);
    const input = { documents: [{ documentId: 'doc-a' }] };
    expect((await client.readDocumentTexts(input)).documents[0]).toMatchObject({
      text: 'café 漢字',
      version,
    });
    fixture.source.read = async () => ({
      status: 'ok',
      text: 'new',
      version: { ...version, seq: 3 },
    });
    expect((await client.readDocumentTexts(input)).documents[0]).toMatchObject({
      text: 'new',
      version: { ...version, seq: 3 },
    });
    expect(digest).toHaveBeenCalledTimes(2);
  } finally {
    digest.mockRestore();
    fixture.scope.close();
  }
});

test('a raw link refuses an already canceled request before transport', async () => {
  const fixture = linkedReader();
  const controller = new AbortController();
  controller.abort(new Error('already stopped'));
  try {
    await expect(
      fixture.client.readDocumentTexts(
        { documents: [{ documentId: 'doc-a' }] },
        { signal: controller.signal },
      ),
    ).rejects.toThrow('already stopped');
    expect(fixture.calls()).toBe(0);
  } finally {
    fixture.scope.close();
  }
});
