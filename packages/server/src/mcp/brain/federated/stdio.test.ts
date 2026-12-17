import { Client as ModernClient } from '@modelcontextprotocol/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CLIENT_INFO_META_KEY } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterEach, describe, expect, test } from 'vitest';
import { forwardToolCall, unknownProject } from './forward.ts';
import { buildFederatedStdioServer } from './stdio.ts';
import type { FederatedBrain, FederatedBrains, FederatedServeOptions } from './types.ts';

const beer: FederatedBrain = { id: 'id-beer', scope: 'acme', name: 'beer' };

function forwardingBrains() {
  const forwarded: { tool: unknown; client: unknown }[] = [];
  const send = async (request: Request) => {
    const { params } = await request.json();
    forwarded.push({ tool: params.name, client: params._meta[CLIENT_INFO_META_KEY] });
    return Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: '{}' }], structuredContent: {} },
    });
  };
  const brains: FederatedBrains = {
    async list() {
      return [beer];
    },
    call: (_brain, call) =>
      forwardToolCall(send, 'https://project.invalid/mcp', {}, call, () =>
        unknownProject('acme/beer'),
      ),
  };
  return { projects: brains, forwarded };
}

const open: { close(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((handle) => handle.close()));
});

function serveOverStdio(brains: FederatedBrains, options: FederatedServeOptions = {}) {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const lifetime = new AbortController();
  const served = serveStdio(
    () => buildFederatedStdioServer('0.0.0', brains, lifetime.signal, options),
    { transport: serverWire },
  );
  open.push({
    async close() {
      lifetime.abort();
      await served.close();
    },
  });
  return clientWire;
}

describe('the federated stdio entry', () => {
  test('forwards a 2025-era host to the brain under the name and version it gave at initialize', async () => {
    const { projects: brains, forwarded } = forwardingBrains();
    const client = new Client({ name: 'claude-code', version: '2.1.170' });
    await client.connect(serveOverStdio(brains));
    open.push(client);
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } });
    await client.callTool({ name: 'search', arguments: { query: 'notes', brain: 'beer' } });
    expect(forwarded).toEqual([
      { tool: 'exec', client: { name: 'claude-code', version: '2.1.170' } },
      { tool: 'search', client: { name: 'claude-code', version: '2.1.170' } },
    ]);
  });

  test('forwards a 2026-07-28 host to the brain under the client info its request carries', async () => {
    const { projects: brains, forwarded } = forwardingBrains();
    const client = new ModernClient(
      { name: 'codex', version: '0.9.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    await client.connect(serveOverStdio(brains));
    open.push(client);
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'beer' } });
    expect(forwarded).toEqual([{ tool: 'exec', client: { name: 'codex', version: '0.9.0' } }]);
  });

  test('serves the relayed tool list and falls back to its own when the relay cannot answer', async () => {
    const { projects: brains } = forwardingBrains();
    const relayed = {
      name: 'relayed-only',
      inputSchema: { type: 'object' as const, properties: {} },
    };
    let answer: () => Promise<{ tools: unknown[] } | undefined> = async () => ({
      tools: [relayed],
    });
    const client = new Client({ name: 'claude-code', version: '2.1.170' });
    await client.connect(
      serveOverStdio(brains, {
        relay: { call: async () => undefined, listTools: () => answer() },
      }),
    );
    open.push(client);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['relayed-only']);
    answer = async () => {
      throw new Error('host gone');
    };
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('exec');
    answer = async () => undefined;
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('exec');
  });

  test('fills in a relayed answer only while the agent was last shown the bundled tool list', async () => {
    const { projects: brains } = forwardingBrains();
    let listed: { tools: unknown[] } | undefined;
    const item = { id: 'doc_1', kind: 'document', path: 'a.md', title: 'A' };
    const usage = {
      state: 'ok',
      usedBytes: 12,
      sampledAt: '2026-11-24T00:00:00.000Z',
      stopBytes: null,
      warnAtBytes: null,
      resumeBelowBytes: null,
    };
    const earlier: Record<string, Record<string, unknown>> = {
      search: { items: [item] },
      brains: usage,
    };
    const filled = [{ items: [{ ...item, snippet: null }] }, usage];
    const relay = {
      call: async ({ tool }: { tool: string }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(earlier[tool]) }],
        structuredContent: earlier[tool],
      }),
      listTools: async () => listed,
    };
    const client = new Client({ name: 'claude-code', version: '2.1.170' });
    await client.connect(serveOverStdio(brains, { relay }));
    open.push(client);
    const relayedAnswers = async () => [
      (await client.callTool({ name: 'search', arguments: { query: 'a' } })).structuredContent,
      (
        await client.callTool({
          name: 'brains',
          arguments: { brain: 'beer', op: { kind: 'get_usage' } },
        })
      ).structuredContent,
    ];
    await client.listTools();
    expect(await relayedAnswers()).toEqual(filled);
    listed = { tools: [] };
    await client.listTools();
    expect(await relayedAnswers()).toEqual([earlier.search, earlier.brains]);
    listed = undefined;
    await client.listTools();
    expect(await relayedAnswers()).toEqual(filled);
  });
});
