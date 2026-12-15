import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import { BRAIN_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_SCOPE, loggerFactory, RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { withoutSelectors } from '@inkeep/openknowledge-server/brain-forwarding';
import {
  BRAIN_MCP_PATH,
  type FederatedBrain,
  type FederatedBrains,
  type FederatedServeOptions,
  loadFederatedTools,
} from '@inkeep/openknowledge-server/brain-mcp';
import { forwardedTypeHeaders } from '../../brain/identity.ts';
import { startHostLivenessWatch } from '../shared/host-liveness.ts';
import { createFederatedLocalBrains } from './federated-brains.ts';
import { hostAnswer, localToolError, probeBrainHost } from './local-brains.ts';

export interface UnifiedMcpOptions {
  readonly startupCwd: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly port?: string;
  readonly serve?: FederatedServeOptions;
}

export class McpLaunchError extends Error {}

export type FederatedStdioStart = (
  brains: FederatedBrains & { close(): Promise<void> },
  serve: FederatedServeOptions,
) => Promise<{ close(): Promise<void> }>;

const startFederatedStdio: FederatedStdioStart = async (brains, serve) => {
  const { serveFederatedStdio } = await loadFederatedTools();
  return serveFederatedStdio(RUNTIME_VERSION, brains, serve);
};

export function serveFederatedBrains(
  brains: FederatedBrains & { close(): Promise<void> },
  ready: string,
  serve: FederatedServeOptions = {},
  start: FederatedStdioStart = startFederatedStdio,
): void {
  void start(brains, serve).then((served) => {
    process.stderr.write(`[mcp] ${ready}\n`);
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      setTimeout(() => process.exit(1), 5000).unref();
      void Promise.allSettled([served.close(), brains.close()]).finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.stdin.once('end', shutdown);
    startHostLivenessWatch({
      getPpid: () => process.ppid,
      onHostGone: (reason) => {
        process.stderr.write(`[mcp] ${reason}; shutting down\n`);
        shutdown();
      },
    });
  });
}

function quiet(): void {
  process.env.OK_CONSOLE_LEVEL = 'silent';
  loggerFactory.configure({ pinoConfig: {} });
}

export function parseLaunchPort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535)
    throw new McpLaunchError(`--port ${raw} is not a port number between 1 and 65535.`);
  return port;
}

export async function fixedPortBrains(
  port: number,
  send: typeof fetch = fetch,
  nameFor: (brainId: string) => Promise<string | undefined> = async () => undefined,
): Promise<FederatedBrains & { close(): Promise<void> }> {
  const url = `http://127.0.0.1:${port}${BRAIN_MCP_PATH}`;
  const busy = new McpLaunchError(
    `The server on port ${port} is running but did not answer within 5 seconds, so it is likely busy with a large change. Wait for it to finish, then retry.`,
  );
  const response = await send(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      [CONNECTION_TYPE_HEADER]: agentConnectionType(process.env, 'mcp'),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'probe', method: 'tools/list', params: {} }),
    signal: AbortSignal.timeout(5000),
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'TimeoutError') throw busy;
    return undefined;
  });
  await response?.body?.cancel().catch(() => undefined);
  const brainId = (response && hostAnswer(response).id) ?? undefined;
  let contractProbeTimedOut = false;
  const timedSend: typeof fetch = (input, init) =>
    send(input, init).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError') contractProbeTimedOut = true;
      throw error;
    });
  const readiness = brainId ? await probeBrainHost(timedSend, url, brainId) : undefined;
  if (readiness === 'unreachable' && contractProbeTimedOut) throw busy;
  if (!brainId || readiness !== 'ready')
    throw new McpLaunchError(
      `The server on port ${port} does not serve the OpenKnowledge brain tools: it is not running, or it is an older OpenKnowledge. Update and restart it, or remove --port and pin the brain with --brain <name> instead.`,
    );
  const brain: FederatedBrain = {
    id: brainId,
    scope: LOCAL_BRAIN_SCOPE,
    name: (await nameFor(brainId)) ?? `port-${port}`,
  };
  return {
    list: async () => [brain],
    current: async () => brain,
    async call(target, call) {
      if (target.id !== brain.id)
        return localToolError('unknown-brain', 'This connection serves one brain only.');
      const { forwardToolCall } = await loadFederatedTools();
      return forwardToolCall(
        send,
        url,
        {
          [BRAIN_ID_HEADER]: brain.id,
          ...forwardedTypeHeaders(call.identity),
        },
        { ...call, arguments: withoutSelectors(call.arguments) },
        () =>
          localToolError(
            'brain-unavailable',
            `The server on port ${port} stopped answering, so nothing ran. Restart it, then retry.`,
            true,
          ),
        undefined,
        {
          brainServer: true,
          onHostMismatch: () =>
            localToolError(
              'host-mismatch',
              `The server on port ${port} now serves a different brain than this connection started with, so nothing ran. Restart the connection, then retry.`,
            ),
        },
      );
    },
    close: async () => undefined,
  };
}

export async function runUnifiedMcp(options: UnifiedMcpOptions): Promise<void> {
  if (
    options.port !== undefined &&
    (options.pinned !== undefined || options.pinnedId !== undefined)
  )
    throw new McpLaunchError('--port cannot be combined with --brain or --brain-id.');
  quiet();
  if (options.port !== undefined) {
    const port = parseLaunchPort(options.port);
    const brains = await fixedPortBrains(port, fetch, async (brainId) => {
      const { discoverLocalBrains } = await import('@inkeep/openknowledge-local-brain');
      const entry = discoverLocalBrains().find(
        (candidate) => candidate.kind !== 'unavailable' && candidate.projectId === brainId,
      );
      return entry && entry.kind !== 'unavailable' ? entry.alias : undefined;
    });
    serveFederatedBrains(brains, `brain on port ${port} ready`, options.serve);
    return;
  }
  const brains = createFederatedLocalBrains({
    startupCwd: options.startupCwd,
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.pinnedId !== undefined ? { pinnedId: options.pinnedId } : {}),
  });
  serveFederatedBrains(brains, 'local brain bridge ready', options.serve);
}
