import type { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { relayToolList } from './relay-tool-list.ts';
import { buildFederatedMcpServer } from './server.ts';
import type { FederatedBrains, FederatedServeOptions } from './types.ts';

export function buildFederatedStdioServer(
  version: string,
  brains: FederatedBrains,
  signal: AbortSignal,
  options: FederatedServeOptions,
): McpServer {
  return relayToolList(buildFederatedMcpServer(version, brains, signal, options), options);
}

export function serveFederatedStdio(
  version: string,
  brains: FederatedBrains,
  options: FederatedServeOptions = {},
): { close(): Promise<void> } {
  const lifetime = new AbortController();
  const served = serveStdio(() =>
    buildFederatedStdioServer(version, brains, lifetime.signal, options),
  );
  return {
    async close() {
      lifetime.abort();
      await served.close();
    },
  };
}
