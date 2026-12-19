import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import {
  CONNECTION_TYPE_HEADER,
  DESKTOP_PRODUCTS,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  desktopGatewayExpectation,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  type GatewayExpectation,
  PIPE_RECONNECT_POLL_MS,
  readFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import {
  MCP_SESSION_ID_HEADER,
  MCP_SESSION_NAME_HEADER,
  RUNTIME_VERSION,
} from '@inkeep/openknowledge-server';
import { isCloudApiCall, toolCallReads } from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import { fillRelayedRecordIds, toolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import {
  BRAIN_NAMES_META_KEY,
  type FederatedBrains,
  type FederatedDeviceSettings,
  type FederatedRelay,
  type FederatedRelayCall,
  type FederatedServeOptions,
  loadFederatedTools,
  MODERN_PROTOCOL_VERSION,
} from '@inkeep/openknowledge-server/brain-mcp';
import {
  createGatewayClient,
  GATEWAY_START_WAIT_MS,
  type LiveGateway,
} from '../../background-host/host/gateway-client.ts';
import {
  hostKindFor,
  type LaunchedHost,
  launchBackgroundHost,
} from '../../background-host/host/launch.ts';
import { AGENT_HEARTBEAT_MS, AGENT_HEARTBEAT_PATH } from '../../background-host/status/activity.ts';
import {
  agentCallNeed,
  type CallRoute,
  type MarksCloudUnchecked,
  olderProcessAnswer,
  placeOf,
  routeCall,
} from '../../brain/call-route.ts';
import {
  envForGatewayExpectation,
  ossBuildFor,
  ossHostOrigin,
} from '../../brain/cli-install-kind.ts';
import {
  blockedConnection,
  blockedRelayError,
  refusedConnection,
} from '../../brain/connection-errors.ts';
import {
  deviceGatewayUnavailable,
  deviceRequestInterrupted,
  installDeviceSettings,
} from '../../brain/device-settings-route.ts';
import { resolveAgentIdentity } from '../../brain/identity.ts';
import { loadCliNativeConfig } from '../../commands/cli-auth.ts';
import type { EarlyLaunch } from './early-handshake.ts';

type ClosableBrains = FederatedBrains & MarksCloudUnchecked & { close(): Promise<void> };
type CallToolResult = NonNullable<Awaited<ReturnType<FederatedRelay['call']>>>;

interface FallbackBrains {
  readonly brains: ClosableBrains;
  readonly pending: Set<Promise<unknown>>;
  closing?: Promise<void>;
}

type PipeGateway = LiveGateway;

export interface CloudPipeOptions {
  readonly startupCwd: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly createFallback: () => ClosableBrains;
  readonly paths?: BackgroundHostPaths;
  readonly cliEntry?: string;
  readonly launch?: (expectation?: GatewayExpectation) => LaunchedHost | undefined;
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly fetch?: typeof fetch;
  readonly version?: string;
  readonly log?: (message: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly heartbeatMs?: number;
  readonly deviceSettings?: FederatedDeviceSettings;
  readonly appSignedIn?: () => boolean;
}

export interface CloudPipe {
  readonly brains: ClosableBrains;
  readonly relay: FederatedRelay;
  mode(): 'gateway' | 'fallback' | 'idle';
}

function jsonRpcResult(text: string): unknown {
  const candidates = text.trimStart().startsWith('{')
    ? [text]
    : text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length));
  for (const candidate of candidates.reverse()) {
    try {
      const parsed = JSON.parse(candidate) as { result?: unknown };
      if (parsed.result !== undefined) return parsed.result;
    } catch {}
  }
  return undefined;
}

function trackFallback<T>(entry: FallbackBrains, result: T): T {
  const pending = Promise.resolve(result);
  entry.pending.add(pending);
  const settled = () => entry.pending.delete(pending);
  void pending.then(settled, settled);
  return result;
}

function delegatingBrains(current: () => FallbackBrains, closeCurrent: () => Promise<void>) {
  const template = current().brains;
  const proxy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(template)) {
    proxy[key] =
      typeof value === 'function'
        ? (...args: unknown[]) => {
            const entry = current();
            const result = (
              entry.brains as unknown as Record<string, (...rest: unknown[]) => unknown>
            )[key]?.(...args);
            return trackFallback(entry, result);
          }
        : value;
  }
  proxy.close = closeCurrent;
  return proxy as unknown as ClosableBrains;
}

export function createCloudPipe(options: CloudPipeOptions): CloudPipe {
  const env = options.env ?? process.env;
  const slot = resolveDesktopProductName(env);
  const product = DESKTOP_PRODUCTS[slot];
  const paths = options.paths ?? backgroundHostPaths(product);
  const version = options.version ?? RUNTIME_VERSION;
  const waitMs = options.waitMs ?? GATEWAY_START_WAIT_MS;
  const send = options.fetch ?? fetch;
  const cliEntry = options.cliEntry ?? process.argv[1] ?? '';
  const expectation =
    slot === 'oss'
      ? desktopGatewayExpectation(ossBuildFor(cliEntry), ossHostOrigin(env))
      : undefined;
  const launch =
    options.launch ??
    ((pinned?: GatewayExpectation) =>
      launchBackgroundHost({
        cliEntry,
        trigger: 'pipe',
        env: envForGatewayExpectation(env, pinned ?? expectation),
      }));
  const identity = resolveAgentIdentity(options.env ?? process.env, 'mcp');
  const connectionId = identity.connectionId ?? randomUUID();
  const agentNameFor = (clientName: string | undefined) =>
    identity.agentName ?? (clientName || undefined);
  let agentName = identity.agentName;
  let initialized = false;
  const selector = options.pinned;
  let switched = false;
  let lastGateway: PipeGateway | undefined;
  let listChanged: (() => void) | undefined;
  const createFallback = (): FallbackBrains => ({
    brains: options.createFallback(),
    pending: new Set(),
  });
  let fallback: FallbackBrains | undefined = createFallback();
  const retiring = new Map<FallbackBrains, Promise<void>>();
  const closeFallback = (entry: FallbackBrains) => (entry.closing ??= entry.brains.close());
  let fallbackUsed = false;
  const note =
    options.log ?? ((message: string) => process.stderr.write(`[openknowledge mcp] ${message}\n`));
  const appSignedIn =
    options.appSignedIn ?? (() => readFederatedMcpPointer(paths.home) !== undefined);
  const useFallback = () => {
    fallback ??= createFallback();
    fallbackUsed = true;
    return undefined;
  };

  let announceFailed = false;
  const announceFailure = (reason: string) => {
    if (!announceFailed)
      note(`the background process did not record this agent session (${reason})`);
    announceFailed = true;
  };
  const announce = async (gateway: PipeGateway) => {
    if (!initialized) return;
    try {
      const response = await send(new URL(AGENT_HEARTBEAT_PATH, gateway.url).toString(), {
        redirect: 'error',
        method: 'POST',
        headers: {
          ...headers(gateway),
          [MCP_SESSION_ID_HEADER]: connectionId,
          ...(agentName ? { [MCP_SESSION_NAME_HEADER]: agentName } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ pipePid: process.pid }),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok || response.status === 404) announceFailed = false;
      else announceFailure(`HTTP ${response.status}`);
    } catch (error) {
      announceFailure(error instanceof Error ? error.message : String(error));
    }
  };

  const handOver = (gateway: PipeGateway) => {
    const changed = lastGateway?.url !== gateway.url || lastGateway?.token !== gateway.token;
    lastGateway = gateway;
    if (changed) void announce(gateway);
    if (fallback && fallbackUsed) {
      note('starting in-process handover');
      const closing = fallback;
      fallback = undefined;
      fallbackUsed = false;
      const draining = Promise.allSettled(closing.pending)
        .then(() => closeFallback(closing))
        .catch((error: unknown) => {
          note(
            `the in-process fallback did not close: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          retiring.delete(closing);
          note('in-process handover ended');
        });
      retiring.set(closing, draining);
    }
    if (!switched && gateway.version !== undefined && gateway.version !== version) {
      switched = true;
      listChanged?.();
    }
  };

  const gateways = createGatewayClient({
    paths,
    productName: product.productName,
    version,
    client: 'pipe',
    expectation,
    launch,
    waitMs,
    onLive: handOver,
  });
  const observe = () => gateways.live();
  const start = (signal?: AbortSignal) => gateways.start(signal);

  const endpoint = (gateway: PipeGateway) => new URL('/mcp', gateway.url).toString();

  const headers = (gateway: PipeGateway) => ({
    authorization: `Bearer ${gateway.token}`,
    [GATEWAY_CLIENT_CWD_HEADER]: options.startupCwd,
    [CONNECTION_TYPE_HEADER]: identity.connectionType,
    ...(selector ? { [GATEWAY_BRAIN_HEADER]: encodeURIComponent(selector) } : {}),
    ...(options.pinnedId !== undefined ? { [GATEWAY_BRAIN_ID_HEADER]: options.pinnedId } : {}),
  });

  const forwardFilled = async (gateway: PipeGateway, call: FederatedRelayCall) =>
    fillRelayedRecordIds(call.tool, await forward(gateway, call), call.arguments);
  const forward = async (gateway: PipeGateway, call: FederatedRelayCall) => {
    if (retiring.size > 0) {
      note('waiting for in-process handover');
      const cancelled = Promise.withResolvers<void>();
      const abort = () => cancelled.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      call.signal.addEventListener('abort', abort, { once: true });
      try {
        if (call.signal.aborted)
          return (await loadFederatedTools()).cancelledBeforeSending(call.tool);
        const finished = await Promise.race([
          Promise.all(retiring.values()).then(() => true),
          cancelled.promise.then(() => false),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), GATEWAY_START_WAIT_MS);
          }),
        ]);
        if (call.signal.aborted)
          return (await loadFederatedTools()).cancelledBeforeSending(call.tool);
        if (!finished) {
          note('in-process handover timed out');
          const { toolError } = await loadFederatedTools();
          return toolError(
            'gateway-unavailable',
            "This agent's local brain connection is still finishing earlier requests; nothing was forwarded or applied. Try again.",
            true,
          );
        }
      } finally {
        clearTimeout(timer);
        call.signal.removeEventListener('abort', abort);
      }
    }
    const { forwardToolCall, toolError } = await loadFederatedTools();
    return forwardToolCall(
      (request) => send(request),
      endpoint(gateway),
      headers(gateway),
      {
        ...call,
        identity: { connectionId, agentName: agentNameFor(call.client?.name) },
      },
      () =>
        toolError('gateway-unavailable', 'The background process did not find that route.', true),
      () =>
        toolError(
          'gateway-unavailable',
          'The background process refused the access token, so nothing ran. Try again.',
          true,
        ),
    );
  };

  const currentFallback = () => {
    fallback ??= createFallback();
    return fallback;
  };

  const routeOf = async (call: FederatedRelayCall, device: boolean): Promise<CallRoute> =>
    routeCall(
      await agentCallNeed(call, {
        settingsOnThisComputer: device,
        cloudOnly: isCloudApiCall(call.tool, call.arguments),
        place: (selector) => placeOf(currentFallback().brains, selector),
      }),
      { app: appSignedIn() },
    );

  type Reached =
    | { readonly kind: 'gateway'; readonly gateway: PipeGateway }
    | { readonly kind: 'answered'; readonly result: CallToolResult | undefined };

  const relayCall = async (call: FederatedRelayCall): Promise<CallToolResult | undefined> => {
    const device =
      call.tool === 'settings' && options.deviceSettings?.handles(call.arguments)
        ? options.deviceSettings
        : undefined;
    const unavailable = async (cause: string, retryable: boolean) =>
      device
        ? deviceGatewayUnavailable(cause, retryable)
        : (await loadFederatedTools()).toolError('gateway-unavailable', cause, retryable);
    const lostAnswer = async (error: unknown) => {
      const { projectCallFailed: brainCallFailed } = await loadFederatedTools();
      const failed = brainCallFailed(call.tool, error, call.readOnly, call.signal);
      return device
        ? deviceRequestInterrupted(toolCallReads(device.definition, call.arguments))
        : failed;
    };
    const notSent = async (error: unknown) =>
      device ? (await loadFederatedTools()).wasNotSent(error) : refusedConnection(error);
    const answered = (result: CallToolResult | undefined): Reached => ({
      kind: 'answered',
      result,
    });
    const startFailure = async (
      failed: Extract<Awaited<ReturnType<typeof start>>, { kind: 'failed' }>,
    ) => {
      if (failed.code === 'blocked') return blockedRelayError();
      if (failed.code === 'older')
        return (await loadFederatedTools()).toolError('server-outdated', failed.cause);
      return unavailable(failed.cause, failed.code !== 'refused' && failed.code !== 'too-new');
    };
    const reach = async (): Promise<Reached> => {
      if (expectation) {
        if (call.signal.aborted)
          return answered((await loadFederatedTools()).cancelledBeforeSending(call.tool));
        const reached = await start(call.signal);
        if (reached.kind === 'live') return { kind: 'gateway', gateway: reached.gateway };
        if (call.signal.aborted)
          return answered((await loadFederatedTools()).cancelledBeforeSending(call.tool));
        return answered(await startFailure(reached));
      }
      const live = await observe();
      if (live) return { kind: 'gateway', gateway: live };
      const route = await routeOf(call, device !== undefined);
      if (route.kind === 'direct') return answered(useFallback());
      if (route.kind === 'refused') return answered(toolResult({ error: route.error }));
      if (call.signal.aborted)
        return answered((await loadFederatedTools()).cancelledBeforeSending(call.tool));
      const started = await start(call.signal);
      if (started.kind === 'live') return { kind: 'gateway', gateway: started.gateway };
      if (call.signal.aborted)
        return answered((await loadFederatedTools()).cancelledBeforeSending(call.tool));
      return answered(await startFailure(started));
    };
    const first = await reach();
    if (first.kind === 'answered') return first.result;
    try {
      return olderProcessAnswer(
        call,
        await forwardFilled(first.gateway, call),
        first.gateway.owner?.service,
      );
    } catch (error) {
      if (blockedConnection(error)) return blockedRelayError();
      if (!(await notSent(error))) return lostAnswer(error);
      const next = await reach();
      if (next.kind === 'answered') return next.result;
      try {
        return olderProcessAnswer(
          call,
          await forwardFilled(next.gateway, call),
          next.gateway.owner?.service,
        );
      } catch (retryError) {
        if (blockedConnection(retryError)) return blockedRelayError();
        if (!(await notSent(retryError))) return lostAnswer(retryError);
        if (!expectation && (await routeOf(call, device !== undefined)).kind === 'direct')
          return useFallback();
        return unavailable('The background process stopped answering.', true);
      }
    }
  };

  const listTools = async () => {
    if (!switched) return undefined;
    const gateway = await observe();
    if (!gateway) {
      note(
        "the background process's tool list could not be read (the background process is not running)",
      );
      return undefined;
    }
    let response: Response;
    try {
      response = await send(endpoint(gateway), {
        method: 'POST',
        headers: {
          ...headers(gateway),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
          'mcp-method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
              'io.modelcontextprotocol/clientCapabilities': {},
              [BRAIN_NAMES_META_KEY]: true,
            },
          },
        }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch (error) {
      note(
        `the background process's tool list could not be read (${error instanceof Error ? error.message : String(error)})`,
      );
      return undefined;
    }
    if (!response.ok) {
      note(`the background process's tool list could not be read (HTTP ${response.status})`);
      return undefined;
    }
    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      note(
        `the background process's tool list could not be read (${error instanceof Error ? error.message : String(error)})`,
      );
      return undefined;
    }
    const result = jsonRpcResult(body) as { tools?: unknown[] } | undefined;
    if (Array.isArray(result?.tools)) return { tools: result.tools };
    note("the background process's tool list could not be parsed");
    return undefined;
  };

  const poll = setInterval(
    () => void observe().catch(() => undefined),
    options.pollMs ?? PIPE_RECONNECT_POLL_MS,
  );
  poll.unref();
  const heartbeat = setInterval(() => {
    if (!initialized) return;
    void observe()
      .then((gateway) => (gateway ? announce(gateway) : undefined))
      .catch(() => undefined);
  }, options.heartbeatMs ?? AGENT_HEARTBEAT_MS);
  heartbeat.unref();

  const delegated = delegatingBrains(currentFallback, async () => {
    clearInterval(poll);
    clearInterval(heartbeat);
    const closing = [...retiring.keys(), ...(fallback ? [fallback] : [])];
    fallback = undefined;
    await Promise.all(closing.map(closeFallback));
  });
  return {
    brains: delegated,
    relay: {
      call: relayCall,
      withFallback: (answer) => {
        const entry = currentFallback();
        fallbackUsed = true;
        return trackFallback(entry, answer(entry.brains));
      },
      listTools,
      attach: (server) => {
        listChanged = () => server.toolListChanged();
        server.onInitialized?.((client) => {
          agentName = agentNameFor(client?.name);
          initialized = true;
          void observe()
            .then((gateway) => {
              if (gateway) return announce(gateway);
            })
            .catch((err: unknown) =>
              announceFailure(err instanceof Error ? err.message : 'Gateway unavailable.'),
            );
        });
      },
    },
    mode: () => (fallbackUsed ? 'fallback' : lastGateway ? 'gateway' : 'idle'),
  };
}

interface CloudPipeLaunch {
  readonly startupCwd: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly serve: FederatedServeOptions;
  readonly start?: EarlyLaunch['start'];
}

export async function runCloudPipe(options: CloudPipeLaunch): Promise<void> {
  const { loggerFactory } = await import('@inkeep/openknowledge-server');
  process.env.OK_CONSOLE_LEVEL = 'silent';
  loggerFactory.configure({ pinoConfig: {} });
  const [
    { createSqliteBrains },
    { createCloudBrains },
    { serveFederatedBrains },
    { discoverySkillRefresher },
    ,
    { cloudPipeServeOptions },
  ] = await Promise.all([
    import('./sqlite-bridge/brains.ts'),
    import('./sqlite-bridge/cloud.ts'),
    import('./unified-run.ts'),
    import('../../integrations/discovery-skill-index.ts'),
    loadFederatedTools(),
    import('./pipe-serve.ts'),
    process.platform === 'darwin' ? loadCliNativeConfig() : undefined,
  ]);
  const deviceSettings = await installDeviceSettings(hostKindFor(process.argv[1] ?? ''));
  const mcpLog = (message: string) => process.stderr.write(`[mcp] ${message}\n`);
  const pipe = createCloudPipe({
    startupCwd: options.startupCwd,
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.pinnedId !== undefined ? { pinnedId: options.pinnedId } : {}),
    createFallback: () =>
      createSqliteBrains({
        startupCwd: options.startupCwd,
        cloud: createCloudBrains({
          log: mcpLog,
          onListed: discoverySkillRefresher(homedir(), mcpLog),
        }),
        ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
        ...(options.pinnedId !== undefined ? { pinnedId: options.pinnedId } : {}),
      }),
    ...(deviceSettings ? { deviceSettings } : {}),
  });
  serveFederatedBrains(
    pipe.brains,
    'Cloud pipe ready',
    options.start
      ? { relay: pipe.relay }
      : {
          ...cloudPipeServeOptions(options.serve),
          ...(deviceSettings ? { deviceSettings } : {}),
          relay: pipe.relay,
        },
    options.start,
  );
}
