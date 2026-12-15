import {
  brainCatalogCue,
  brainIndexCue,
  MCP_BRAIN_INDEX_MAX_CHARS,
  workspaceIndexCue,
} from '@inkeep/openknowledge-core';
import type { McpServer } from '@modelcontextprotocol/server';
import { getLogger } from '../../../runtime-logger.ts';
import { recordAdvertisedToolList } from './relayed-tool-lists.ts';
import type { FederatedServeOptions } from './types.ts';

type LocalListHandler = (request: never, context: never) => unknown;
type ListResult = { readonly tools: readonly { name: string; description?: string }[] };

const log = getLogger('mcp:federated-relay');

export const TOOL_DESCRIPTION_MAX_BYTES = 2000;
const BRAIN_INDEX_WAIT_MS = 1_500;

function replaceToolList(
  mcp: McpServer,
  unavailable: { readonly event: string; readonly message: string },
  next: (local: () => Promise<unknown>, params: unknown) => Promise<unknown>,
): McpServer {
  const lookup = (mcp.server as unknown as { _getRequestHandler?: unknown })._getRequestHandler;
  const local =
    typeof lookup === 'function'
      ? (lookup.call(mcp.server, 'tools/list') as LocalListHandler | undefined)
      : undefined;
  if (!local) {
    log.warn({ event: unavailable.event }, unavailable.message);
    return mcp;
  }
  mcp.server.removeRequestHandler('tools/list');
  mcp.server.setRequestHandler(
    'tools/list',
    async (request, context) =>
      (await next(
        async () => local(request as never, context as never),
        (request as { params?: unknown }).params,
      )) as never,
  );
  return mcp;
}

export function relayToolList(mcp: McpServer, options: FederatedServeOptions): McpServer {
  const relay = options.relay;
  if (!relay?.listTools) return mcp;
  return replaceToolList(
    mcp,
    {
      event: 'federated.tool-list-relay-unavailable',
      message:
        'The MCP SDK no longer exposes the tools/list handler, so agents see the bundled tool list instead of the running host’s.',
    },
    async (local) => {
      const relayed = await relay.listTools?.().catch(() => undefined);
      recordAdvertisedToolList(relay, relayed !== undefined);
      return relayed ?? local();
    },
  );
}

async function indexed<T>(
  source: (() => Promise<T | undefined>) | undefined,
  what: 'brain' | 'workspace',
): Promise<T | undefined> {
  if (!source) return undefined;
  let settled = false;
  const listed = source().then(
    (items) => {
      settled = true;
      return items;
    },
    (error: unknown) => {
      settled = true;
      log.warn(
        {
          event: `federated.tool-list-${what}-index-failed`,
          errorClass: error instanceof Error ? error.name : typeof error,
        },
        `tool descriptions went out without ${what} names: the ${what} list failed`,
      );
      return undefined;
    },
  );
  const timeout = new Promise<undefined>((resolve) =>
    AbortSignal.timeout(BRAIN_INDEX_WAIT_MS).addEventListener('abort', () => {
      if (!settled)
        log.info(
          { event: `federated.tool-list-${what}-index-late`, waitMs: BRAIN_INDEX_WAIT_MS },
          `tool descriptions went out without ${what} names: the ${what} list was not ready in time`,
        );
      resolve(undefined);
    }),
  );
  return Promise.race([listed, timeout]);
}

const utf8 = new TextEncoder();
const byteLength = (text: string) => utf8.encode(text).length;

export function brainIndexToolList(mcp: McpServer, options: FederatedServeOptions): McpServer {
  if (!options.projectIndex && !options.workspaceIndex) return mcp;
  return replaceToolList(
    mcp,
    {
      event: 'federated.tool-list-brain-index-unavailable',
      message:
        'The MCP SDK no longer exposes the tools/list handler, so tool descriptions carry no brain names.',
    },
    async (local) => {
      const [listed, projects, workspaces] = await Promise.all([
        local() as Promise<ListResult>,
        indexed(options.projectIndex, 'brain'),
        indexed(options.workspaceIndex, 'workspace'),
      ]);
      const cueFor = (tool: string, room: number): string | undefined => {
        if (tool === 'brains') return projects && brainCatalogCue(projects, room, byteLength);
        if (tool === 'search')
          return (
            projects &&
            brainIndexCue(projects, Math.min(room, MCP_BRAIN_INDEX_MAX_CHARS), byteLength)
          );
        if (tool === 'workspaces')
          return workspaces && workspaceIndexCue(workspaces, room, byteLength);
        return undefined;
      };
      return {
        ...listed,
        tools: listed.tools.map((tool) => {
          const base = `${tool.description ?? ''}\n\n`;
          const cue = cueFor(tool.name, TOOL_DESCRIPTION_MAX_BYTES - byteLength(base));
          return cue ? { ...tool, description: `${base}${cue}` } : tool;
        }),
      };
    },
  );
}
