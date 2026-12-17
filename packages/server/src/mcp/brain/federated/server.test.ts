import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { type CallToolResult, InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { buildFederatedMcpServer } from './server.ts';
import type { FederatedBrains, ForwardedToolCall } from './types.ts';

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function answeredById({
  threadId,
  messages,
  ...thread
}: {
  readonly threadId: string;
  readonly messages: readonly { readonly messageId: string }[];
}) {
  return {
    ...thread,
    id: threadId,
    messages: messages.map(({ messageId, ...message }) => ({
      ...message,
      id: messageId,
    })),
  };
}

test('a client that names itself only when it connects is still named on every forwarded call', async () => {
  const calls: ForwardedToolCall[] = [];
  const brains: FederatedBrains = {
    list: async () => [{ id: 'id-wine', scope: 'acme', name: 'wine' }],
    async call(_brain, call): Promise<CallToolResult> {
      calls.push(call);
      return { content: [{ type: 'text', text: 'served' }] };
    },
  };
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'claude-code', version: '2.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });

  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'wine' } });
  await client.callTool({ name: 'exec', arguments: { command: 'pwd', brain: 'wine' } });

  expect(calls.map((call) => call.client)).toEqual([
    { name: 'claude-code', version: '2.1.0' },
    { name: 'claude-code', version: '2.1.0' },
  ]);
});

test('fills a relayed comment page from a brain on the previous code, keeping its fields and cursor', async () => {
  const thread = {
    threadId: 'thread-1',
    docId: 'doc-1',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: 'person-1',
    status: 'open',
    createdAt: 1,
    createdAtIso: new Date(1).toISOString(),
    messages: [
      {
        messageId: 'message-1',
        threadId: 'thread-1',
        createdBy: 'person-1',
        body: 'hello',
        createdAt: 1,
        createdAtIso: new Date(1).toISOString(),
      },
    ],
    later: true,
  };
  const older = { items: [thread], nextCursor: 'cursor-2' };
  const lifetime = new AbortController();
  const brains: FederatedBrains = { list: async () => [], call: async () => ({ content: [] }) };
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal, {
    relay: {
      async call() {
        return {
          content: [{ type: 'text', text: JSON.stringify(older) }],
          structuredContent: older,
        } as CallToolResult;
      },
      async withFallback(answer) {
        return answer(brains);
      },
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'chatgpt', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });

  const result = await client.callTool({
    name: 'comments',
    arguments: { op: { kind: 'list', documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73' } },
  });
  const filled = {
    items: [
      {
        ...answeredById(thread),
      },
    ],
    nextCursor: 'cursor-2',
  };
  expect(result.structuredContent).toEqual(filled);
  const [text] = result.content as { type: string; text: string }[];
  expect(JSON.parse(text?.text ?? '{}')).toEqual(filled);
});

test.each(['timestamp', 'createdAt'])(
  'answers a relayed file version page whose items name their time %s with the createdAt the versions tool advertises, beside its notices',
  async (named) => {
    const fileVersion = {
      version: `aver_${'1'.repeat(26)}`,
      name: 'diagram.png',
      etag: '"older"',
      size: 3,
      contentType: 'image/png',
      assetClass: 'png',
      source: 'upload',
      current: true,
      restoredFrom: null,
    };
    const recordedAt = '2026-12-04T10:00:00.000Z';
    const relayedPage = { items: [{ ...fileVersion, [named]: recordedAt }], nextCursor: null };
    const notice = { type: 'text' as const, text: 'Folder sync stopped for wine.' };
    const lifetime = new AbortController();
    const brains: FederatedBrains = {
      list: async () => [],
      call: async () => ({ content: [] }),
    };
    const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal, {
      relay: {
        async call() {
          return {
            content: [{ type: 'text', text: JSON.stringify(relayedPage) }, notice],
            structuredContent: relayedPage,
          } as CallToolResult;
        },
        async withFallback(answer) {
          return answer(brains);
        },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'chatgpt', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    closers.push(async () => {
      lifetime.abort();
      await client.close();
      await server.close();
    });

    const result = await client.callTool({
      name: 'versions',
      arguments: { op: { kind: 'list_asset', assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2' } },
    });

    const advertised = { items: [{ ...fileVersion, createdAt: recordedAt }], nextCursor: null };
    expect(result.structuredContent).toEqual(advertised);
    const [text, ...rest] = result.content as { type: string; text: string }[];
    expect(JSON.parse(text?.text ?? '{}')).toEqual(advertised);
    expect(rest).toEqual([notice]);
  },
);

test('answers a relayed comment get from a brain on the previous code as the flat thread', async () => {
  const thread = {
    threadId: 'thread-1',
    docId: 'doc-1',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: 'person-1',
    status: 'open',
    createdAt: 1,
    createdAtIso: new Date(1).toISOString(),
    messages: [
      {
        messageId: 'message-1',
        threadId: 'thread-1',
        createdBy: 'person-1',
        body: 'hello',
        createdAt: 1,
        createdAtIso: new Date(1).toISOString(),
      },
    ],
  };
  const older = { thread };
  const lifetime = new AbortController();
  const brains: FederatedBrains = { list: async () => [], call: async () => ({ content: [] }) };
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal, {
    relay: {
      async call() {
        return {
          content: [{ type: 'text', text: JSON.stringify(older) }],
          structuredContent: older,
        } as CallToolResult;
      },
      async withFallback(answer) {
        return answer(brains);
      },
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'chatgpt', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });

  const result = await client.callTool({
    name: 'comments',
    arguments: { op: { kind: 'get', threadId: 'thread-1' } },
  });
  const flat = {
    ...answeredById(thread),
  };
  expect(result.structuredContent).toEqual(flat);
  const [text] = result.content as { type: string; text: string }[];
  expect(JSON.parse(text?.text ?? '{}')).toEqual(flat);
});

test.each([
  ['stable', 'openknowledge'],
  ['oss', 'openknowledge-oss'],
] as const)('initialize names %s with a title, a website and public icons', async (slot, name) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', slot);
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer(
    '0.0.0',
    { list: async () => [], call: async () => ({ content: [] }) },
    lifetime.signal,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'chatgpt', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });

  const info = client.getServerVersion();
  expect(info).toMatchObject({
    name,
    title: 'OpenKnowledge',
    websiteUrl: 'https://openknowledge.ai',
  });
  expect(info?.icons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ mimeType: 'image/png', sizes: ['512x512'] }),
      expect.objectContaining({ mimeType: 'image/svg+xml', sizes: ['any'] }),
    ]),
  );
  for (const icon of info?.icons ?? [])
    expect(icon.src).toMatch(/^https:\/\/app\.openknowledge\.com\//);
});

test("a client's cancellation reaches the relayed call, and the fallback after it sends nothing", async () => {
  const sent: ForwardedToolCall[] = [];
  const brains: FederatedBrains = {
    list: async () => [{ id: 'id-wine', scope: 'acme', name: 'wine' }],
    async call(_brain, call): Promise<CallToolResult> {
      sent.push(call);
      return { content: [{ type: 'text', text: 'served' }] };
    },
  };
  const relayed = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const fellBack = Promise.withResolvers<CallToolResult>();
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer('0.0.0', brains, lifetime.signal, {
    relay: {
      async call(call) {
        relayed.resolve(call.signal);
        await release.promise;
        return undefined;
      },
      async withFallback(answer) {
        const result = await answer(brains);
        fellBack.resolve(result);
        return result;
      },
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'claude-code', version: '2.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    lifetime.abort();
    await client.close();
    await server.close();
  });

  const cancel = new AbortController();
  const pending = client
    .callTool(
      { name: 'exec', arguments: { command: 'touch late.md', brain: 'acme/wine' } },
      undefined,
      { signal: cancel.signal },
    )
    .catch((error: unknown) => error);
  const relaySignal = await relayed.promise;
  cancel.abort();
  await pending;
  await client.ping();
  expect(relaySignal.aborted).toBe(true);
  expect(lifetime.signal.aborted).toBe(false);

  release.resolve();
  const fallback = await fellBack.promise;
  expect(sent).toEqual([]);
  expect(fallback.structuredContent).toEqual({
    error: {
      code: 'api-cancelled',
      message: 'The request was cancelled before it was sent, so nothing ran.',
      retryable: true,
      data: { appliedNothing: true },
    },
  });
});

test("a client's cancellation reaches a relayed Cloud API call", async () => {
  const relayed = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const server = buildFederatedMcpServer(
    '0.0.0',
    { list: async () => [], call: async () => ({ content: [] }), callApi: async () => ({}) },
    lifetime.signal,
    {
      relay: {
        async call(call) {
          relayed.resolve(call.signal);
          await release.promise;
          return { content: [] };
        },
      },
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'claude-code', version: '2.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    release.resolve();
    lifetime.abort();
    await client.close();
    await server.close();
  });

  const cancel = new AbortController();
  const pending = client
    .callTool({ name: 'workspaces', arguments: { op: { kind: 'list' } } }, undefined, {
      signal: cancel.signal,
    })
    .catch((error: unknown) => error);
  const relaySignal = await relayed.promise;
  cancel.abort();
  await pending;
  await client.ping();
  expect(relaySignal.aborted).toBe(true);
  expect(lifetime.signal.aborted).toBe(false);
});
