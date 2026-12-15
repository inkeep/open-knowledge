import { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { connectFetchMcpClient } from './client.test-helper.ts';

const ENDPOINT = 'http://mcp.test/mcp';
const ECHO = {
  description: 'Echo the supplied text.',
  inputSchema: z.object({ text: z.string() }),
};

type ServerFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

function toRequest(input: string | URL, init?: RequestInit): Request {
  return new Request(typeof input === 'string' ? input : input.href, init);
}

function modernServerFetch(): ServerFetch {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'era-test-server', version: '0.0.0' });
    server.registerTool('echo', ECHO, ({ text }) => ({ content: [{ type: 'text', text }] }));
    return server;
  });
  return (input, init) => handler.fetch(toRequest(input, init));
}

function legacyServerFetch(): ServerFetch {
  return async (input, init) => {
    const server = new LegacyMcpServer({ name: 'era-test-server', version: '0.0.0' });
    server.registerTool('echo', ECHO, ({ text }) => ({ content: [{ type: 'text', text }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(toRequest(input, init));
  };
}

describe('MCP test client eras', () => {
  const opened: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (opened.length > 0) await opened.pop()?.close();
  });

  it('drives a 2026-07-28 server on the modern era', async () => {
    const client = await connectFetchMcpClient(ENDPOINT, modernServerFetch(), { era: 'modern' });
    opened.push(client);
    expect(client.getProtocolEra()).toBe('modern');
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hello' } });
    expect(result.content).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('refuses a 2025-era server rather than silently falling back', async () => {
    await expect(
      connectFetchMcpClient(ENDPOINT, legacyServerFetch(), { era: 'modern' }),
    ).rejects.toMatchObject({ code: 'ERA_NEGOTIATION_FAILED' });
  });

  it('drives the same 2025-era server on the default legacy era', async () => {
    const client = await connectFetchMcpClient(ENDPOINT, legacyServerFetch());
    opened.push(client);
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hello' } });
    expect(result.content).toEqual([{ type: 'text', text: 'hello' }]);
  });
});
