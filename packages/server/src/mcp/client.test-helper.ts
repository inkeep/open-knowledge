import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';

const MODERN_MCP_PROTOCOL_VERSION = '2026-07-28';

type McpClientEra = 'legacy' | 'modern';

export interface FetchMcpClientOptions {
  readonly era?: McpClientEra;
  readonly name?: string;
}

const LOCAL_MCP = { headers: { 'openknowledge-connection-type': 'local_mcp' } };

type McpFetch = NonNullable<StreamableHTTPClientTransportOptions['fetch']>;

export async function connectInMemoryMcpClient(
  register: (server: McpServer) => void,
): Promise<{ readonly client: ModernClient; readonly close: () => Promise<void> }> {
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: 'in-memory-test-server', version: '0.0.0' },
      { capabilities: { tools: { listChanged: false } } },
    );
    register(server);
    return server;
  });
  const client = await connectFetchMcpClient(
    'https://in-memory-test.invalid/mcp',
    (url, init) => handler.fetch(new Request(String(url), init as RequestInit)),
    { era: 'modern' },
  );
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

export function connectFetchMcpClient(
  url: string,
  fetch: McpFetch,
  options?: { readonly era?: 'legacy'; readonly name?: string },
): Promise<Client>;
export function connectFetchMcpClient(
  url: string,
  fetch: McpFetch,
  options: { readonly era: 'modern'; readonly name?: string },
): Promise<ModernClient>;
export function connectFetchMcpClient(
  url: string,
  fetch: McpFetch,
  options?: FetchMcpClientOptions,
): Promise<Client | ModernClient>;
export async function connectFetchMcpClient(
  url: string,
  fetch: McpFetch,
  options?: FetchMcpClientOptions,
): Promise<Client | ModernClient> {
  if (options?.era === 'modern') {
    const modern = new ModernClient(
      { name: options.name ?? 'fetch-test-client', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: MODERN_MCP_PROTOCOL_VERSION } } },
    );
    await modern.connect(
      new ModernStreamableHTTPClientTransport(new URL(url), { fetch, requestInit: LOCAL_MCP }),
    );
    return modern;
  }
  const client = new Client({ name: options?.name ?? 'fetch-test-client', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { fetch, requestInit: LOCAL_MCP }),
  );
  return client;
}
