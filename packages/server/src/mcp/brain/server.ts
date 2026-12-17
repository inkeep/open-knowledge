import { normalizeMcpClientName } from '@inkeep/openknowledge-core/public-api';
import {
  type CallToolResult,
  createMcpHandler,
  McpServer,
  type ProtocolEra,
  type ServerContext,
} from '@modelcontextprotocol/server';
import type { RawWriterId } from '../../agent-id.ts';
import type { ExecCallDeps } from '../../bash/exec-call.ts';
import { currentMcpServerName } from '../../constants.ts';
import type { RunClientInfo } from '../../identity/run-binding.ts';
import { operationCategory, traceOperation, traceOperationSync } from '../../operation-tracing.ts';
import { getLogger } from '../../runtime-logger.ts';
import { type BrainToolDefinition, brainToolDefinitions } from './definitions.ts';
import {
  type BrainHostBinding,
  generatedToolProcedures,
  registerGeneratedBrainTool,
  servesTool,
} from './generated/binding/brain-host.ts';
import type { ForwardedCallIdentity } from './generated/binding/types.ts';
import { entriesKeptAfterCut, withinLinksBudget } from './generated/extras/links-budget.ts';
import { brainHostedProcedures } from './generated/tools/assemble.ts';
import { BRAIN_GENERATED_TOOLS, toolRow } from './generated/tools/registry.ts';
import { admitRawArguments } from './shared/admission.ts';
import type { BrainNameSource } from './shared/brain.ts';
import { type BrainCaller, callerAgentIdentity, callerWithClientName } from './shared/caller.ts';
import type { BrainExecDeps } from './shared/commit.ts';
import {
  handshakeClientOf,
  LEGACY_SESSION_HEADER,
  withHandshakeSession,
} from './shared/handshake-session.ts';
import { isForwardedCall, withPageGuidance, wrotePage } from './shared/page-guidance.ts';
import type { AgentPresenceWriter } from './shared/presence.ts';
import {
  CLOUD_MCP_INSTRUCTIONS,
  cloudMcpServerInfo,
  isSubscriptionListen,
} from './shared/protocol.ts';
import { calledToolName } from './shared/request-body.ts';
import { traceToolCall, UNSUPPORTED_BRAIN_CODE } from './shared/result.ts';
import {
  clearRunScope,
  type RunScope,
  requestClientInfo,
  runScope,
  setRunScope,
} from './shared/run.ts';
import { withBrainSkills } from './shared/skills-hint.ts';
import {
  type BrainSkillsSource,
  registerSkillsExtension,
  SKILLS_EXTENSION,
} from './skills-extension.ts';
import { type BrainCommentCounts, register as registerProjectExec } from './tools/exec.ts';
import { type BrainUploadTools, uploadDoor } from './tools/upload.ts';

const log = getLogger('mcp:brain-server');

export interface BrainMcpServeOptions {
  readonly execRequestRefusal?: BrainExecDeps['execRequestRefusal'];
  readonly mapActionRefusal?: RunScope['mapActionRefusal'];
  readonly exec: ExecCallDeps;
  readonly caller: BrainCaller;
  readonly handshakeClient?: RunClientInfo;
  readonly writerClient?: WriterClient;
  readonly project?: BrainNameSource;
  readonly version: string;
  readonly cloudIdentity?: true;
  readonly v1?: BrainHostBinding;
  readonly comments?: BrainCommentCounts;
  readonly uploads?: BrainUploadTools;
  readonly agentPresence?: AgentPresenceWriter;
  readonly skills?: BrainSkillsSource;
  readonly brainUrl?: () => Promise<string | undefined>;
  readonly suppliedWriterId?: RawWriterId;
}

export type BrainMcpFetch = (
  request: Request,
  body: unknown,
  options: BrainMcpServeOptions,
) => Promise<Response>;

function afterBody(response: Response, done: () => void): Response {
  const source = response.body;
  if (!source) {
    done();
    return response;
  }
  const reader = source.getReader();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { value, done: ended } = await reader.read();
        if (ended) {
          controller.close();
          done();
          return;
        }
        controller.enqueue(value);
      },
      async cancel(reason) {
        await reader.cancel(reason);
        done();
      },
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
}

function registerBrainTools(
  mcp: McpServer,
  options: Pick<
    BrainMcpServeOptions,
    | 'exec'
    | 'execRequestRefusal'
    | 'caller'
    | 'handshakeClient'
    | 'writerClient'
    | 'v1'
    | 'comments'
    | 'uploads'
    | 'agentPresence'
    | 'skills'
    | 'cloudIdentity'
    | 'brainUrl'
    | 'suppliedWriterId'
  >,
  signal: AbortSignal,
): void {
  const connectionClient = (context: ServerContext | undefined) =>
    context === undefined
      ? undefined
      : (requestClientInfo(context, mcp) ?? options.handshakeClient);
  const tools = {
    exec: options.exec,
    execRequestRefusal: options.execRequestRefusal,
    caller: (context: ServerContext | undefined) =>
      callerWithWriterClient(
        callerWithClientName(options.caller, connectionClient(context)?.name),
        options.writerClient,
        connectionClient(context)?.name,
      ),
    clientName: (context: ServerContext | undefined) => connectionClient(context)?.name,
    abortSignal: signal,
    agentPresence: options.agentPresence,
    brainUrl: options.brainUrl,
    suppliedWriterId: options.suppliedWriterId,
  };
  const sessionIdentity = (context: ServerContext): ForwardedCallIdentity => {
    const mcpClient = connectionClient(context);
    const caller = tools.caller(context);
    return {
      ...callerAgentIdentity(caller),
      ...(mcpClient === undefined ? {} : { mcpClient }),
      ...(caller.writer === undefined ? {} : { writer: caller.writer }),
    };
  };
  registerProjectExec(mcp, tools, options.comments);
  registerGeneratedBrainTool(mcp, options.v1, 'properties', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'versions', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'skills', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'skill_registry', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'search', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'comments', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'trash', signal, sessionIdentity);
  registerGeneratedBrainTool(
    mcp,
    options.v1,
    'upload',
    signal,
    sessionIdentity,
    options.uploads &&
      uploadDoor(options.uploads, tools.caller, (context) => connectionClient(context)?.name),
  );
  registerGeneratedBrainTool(mcp, options.v1, 'read_asset', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'links', signal, sessionIdentity);
  registerGeneratedBrainTool(mcp, options.v1, 'settings', signal, sessionIdentity);
  if (options.cloudIdentity !== true)
    registerGeneratedBrainTool(mcp, options.v1, 'brains', signal, sessionIdentity);
}

export function recordBrainToolDefinitions(): readonly BrainToolDefinition[] {
  const recorded: BrainToolDefinition[] = [];
  const recorder = {
    registerTool(name: string, config: BrainToolDefinition['config']) {
      recorded.push({ name, config });
      return {};
    },
  } as unknown as McpServer;
  registerBrainTools(
    recorder,
    {
      exec: {} as ExecCallDeps,
      caller: {} as BrainCaller,
      v1: {
        projectId: 'local',
        binding: {
          served: new Set([...generatedToolProcedures(), ...brainHostedProcedures()]),
          call: async () => ({}),
        },
      },
      comments: {} as BrainCommentCounts,
      uploads: {} as BrainUploadTools,
    },
    new AbortController().signal,
  );
  return recorded;
}

const UNSUPPORTED_ROUTE: Readonly<Record<string, string>> = {
  upload: 'This brain stores no uploaded files, so there is no other route to add one.',
};

export function unsupportedToolResult(tool: string) {
  const error = {
    code: UNSUPPORTED_BRAIN_CODE,
    message: `\`${tool}\` is not available for this brain, so nothing ran. ${UNSUPPORTED_ROUTE[tool] ?? 'Its other tools still work; use `exec` to read and change its files.'}`,
    retryable: false,
  };
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error }) }], isError: true };
}

function registerUnsupportedTools(
  mcp: McpServer,
  options: Pick<BrainMcpServeOptions, 'v1' | 'uploads'>,
  calledTool: string | undefined,
): void {
  const optional: Record<string, unknown> = {};
  for (const name of BRAIN_GENERATED_TOOLS) {
    if (toolRow(name)?.projectHost?.unsupportedOnlyWhenCalled && calledTool !== name) continue;
    optional[name] =
      servesTool(options.v1, name) || (name === 'upload' && options.uploads !== undefined);
  }
  for (const { name, config } of brainToolDefinitions()) {
    if (!(name in optional) || optional[name]) continue;
    mcp.registerTool(name, config, async () => unsupportedToolResult(name));
  }
}

type ToolCallback = (...params: unknown[]) => Promise<CallToolResult>;

type RegisterTool = (
  name: string,
  config: { readonly outputSchema?: { readonly shape?: object } },
  callback: ToolCallback,
) => unknown;

function traceBrainTools(
  mcp: McpServer,
  skills: BrainSkillsSource | undefined,
  pageGuidance: boolean,
): McpServer {
  const original = Reflect.get(mcp, 'registerTool') as RegisterTool;
  const tracing: RegisterTool = (name, config, callback) => {
    const hints = 'brainSkills' in (config.outputSchema?.shape ?? {});
    const guided = pageGuidance && name === 'exec';
    return original.call(mcp, name, config, (...params) =>
      traceToolCall(name, async (span) => {
        const called = await callback(...params);
        const context = params.at(-1) as ServerContext;
        const result =
          guided && !isForwardedCall(context.mcpReq._meta) && wrotePage(called)
            ? withPageGuidance(called)
            : called;
        if (!hints) return result;
        const hinted = await withBrainSkills(result, context.mcpReq._meta, skills);
        if (
          skills === undefined ||
          hinted.outcome !== 'attached' ||
          toolRow(name)?.projectHost?.answer !== 'links-budget'
        ) {
          span.set({ skills_hint: hinted.outcome });
          return hinted.result;
        }
        const fitted = withinLinksBudget(hinted.result);
        if (entriesKeptAfterCut(hinted.result, fitted) === undefined) {
          span.set({ skills_hint: 'attached' });
          return fitted;
        }
        log.warn(
          { brainId: skills.projectId, tool: name },
          'project skills hint left out: the reply has no room for it without cutting entries',
        );
        span.set({ skills_hint: 'over-budget' });
        return result;
      }),
    );
  };
  Reflect.set(mcp, 'registerTool', tracing);
  return mcp;
}

function buildBrainMcpServer(
  options: BrainMcpServeOptions,
  signal: AbortSignal,
  calledTool: string | undefined,
): McpServer {
  const serverInfo = options.cloudIdentity
    ? cloudMcpServerInfo(currentMcpServerName(), options.version)
    : { name: currentMcpServerName(), version: options.version };
  return traceOperationSync('mcp.server.construct', () => {
    const mcp = traceBrainTools(
      admitRawArguments(
        new McpServer(serverInfo, {
          capabilities: {
            tools: { listChanged: false },
            ...(options.skills && {
              resources: { listChanged: false },
              extensions: { [SKILLS_EXTENSION]: {} },
            }),
          },
          ...(options.cloudIdentity ? { instructions: CLOUD_MCP_INSTRUCTIONS } : {}),
        }),
        { brainsServed: options.cloudIdentity !== true },
      ),
      options.skills,
      options.cloudIdentity === true,
    );
    registerBrainTools(mcp, options, signal);
    registerUnsupportedTools(mcp, options, calledTool);
    if (options.skills) registerSkillsExtension(mcp, options.skills);
    return mcp;
  });
}

class BrainMcpRequestState implements RunScope {
  readonly mapActionRefusal?: RunScope['mapActionRefusal'];
  readonly options: BrainMcpServeOptions;
  readonly project?: BrainNameSource;
  readonly calledTool?: string;

  constructor(options: BrainMcpServeOptions, calledTool: string | undefined) {
    this.options = options;
    this.calledTool = calledTool;
    this.mapActionRefusal = options.mapActionRefusal;
    this.project = options.project;
  }
}

export function createBrainMcpFetch(): BrainMcpFetch {
  const factory = (context: { era: ProtocolEra; requestInfo?: Request }) => {
    const request = context.requestInfo;
    if (request === undefined)
      throw new Error('The brain MCP handler built a server for a request it did not carry.');
    const state = runScope(request);
    if (!(state instanceof BrainMcpRequestState))
      throw new Error('The brain MCP request was served without its per-request state.');
    return buildBrainMcpServer(state.options, request.signal, state.calledTool);
  };
  const handler = createMcpHandler(factory);
  return async (request, body, options) => {
    const handshakeClient = handshakeClientOf(request.headers.get(LEGACY_SESSION_HEADER));
    const state = new BrainMcpRequestState(
      handshakeClient === undefined ? options : { ...options, handshakeClient },
      calledToolName(body),
    );
    setRunScope(request, state);
    const done = () => clearRunScope(request);
    const listen = isSubscriptionListen(body) ? createMcpHandler(factory) : undefined;
    let response: Response;
    try {
      response = await traceOperation(
        'mcp.dispatch',
        {
          rpc:
            operationCategory(
              'rpc',
              body && typeof body === 'object' && 'method' in body ? body.method : undefined,
            ) ?? 'other',
        },
        () => (listen ?? handler).fetch(request, { parsedBody: body }),
      );
    } catch (error) {
      done();
      throw error;
    }
    if (listen)
      await listen
        .close()
        .catch((error: unknown) =>
          log.warn(
            { err: error, runId: options.caller.session },
            'the MCP subscription stream was not closed after its response',
          ),
        );
    return afterBody(withHandshakeSession(body, response), done);
  };
}

function namedClient(name: string | undefined): string | null {
  return normalizeMcpClientName(name);
}

export interface WriterClient {
  readonly trustsRun: boolean;
  readonly displayName?: string;
}

function callerWithWriterClient(
  caller: BrainCaller,
  client: WriterClient | undefined,
  requestName: string | undefined,
): BrainCaller {
  const { writer } = caller;
  if (client === undefined || writer === undefined || writer.sessionName !== null) return caller;
  const sessionName =
    namedClient(requestName) ?? (client.trustsRun ? namedClient(client.displayName) : null);
  return sessionName === null ? caller : { ...caller, writer: { ...writer, sessionName } };
}
