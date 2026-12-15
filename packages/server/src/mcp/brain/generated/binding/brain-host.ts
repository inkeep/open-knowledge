import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { apiCallFailed } from '../../federated/relay.ts';
import { toolResult } from '../../shared/result.ts';
import { requestSignal, toolBrainRefusal } from '../../shared/run.ts';
import {
  entriesKeptAfterCut,
  FIRST_ENTRY_TOO_LARGE,
  withinLinksBudget,
} from '../extras/links-budget.ts';
import {
  type BrainFileReads,
  runToolApiCall,
  type ToolApiCall,
  type ToolApiStep,
  UPLOAD_READS_BY_INPUT,
  uploadReadAnswer,
  uploadReadCall,
  withSmallImage,
} from '../extras/read-asset.ts';
import {
  brainHostTool,
  cloudMcpTool,
  type FederatedApiTool,
  requiredGeneratedTool,
} from '../tools/assemble.ts';
import { chosenApiOperation, chosenOpKind, operationFields } from '../tools/operations.ts';
import {
  ACCOUNT_GENERATED_TOOLS,
  BRAIN_GENERATED_TOOLS,
  type HostedGeneratedTool,
  toolRow,
} from '../tools/registry.ts';
import { callApiOperation } from './run.ts';
import type { ForwardedCallIdentity, V1Binding } from './types.ts';

export interface BrainHostBinding {
  readonly projectId: string;
  readonly binding: Required<V1Binding>;
  readonly fileReads?: BrainFileReads;
}

type SessionIdentity = (context: ServerContext) => ForwardedCallIdentity;

export function generatedToolProcedures(): ReadonlySet<string> {
  return new Set([
    ...[...BRAIN_GENERATED_TOOLS, ...ACCOUNT_GENERATED_TOOLS].flatMap((name) =>
      requiredGeneratedTool(name).ops.map(({ path }) => path.join('.')),
    ),
    ...UPLOAD_READS_BY_INPUT.map(({ operation }) => operation.path.join('.')),
  ]);
}

function hostTool(host: BrainHostBinding | undefined, name: string): FederatedApiTool {
  const hosted = brainHostTool(name);
  if (hosted !== undefined) return hosted;
  const full = requiredGeneratedTool(name);
  const cloud = cloudMcpTool(name);
  const withheld = full.ops.filter(({ op }) => Object.hasOwn(cloud.config.withheldOps ?? {}, op));
  const unserved =
    withheld.length > 0 && withheld.every(({ path }) => !host?.binding.served.has(path.join('.')));
  return host !== undefined && unserved ? cloud : full;
}

export function servesTool(host: BrainHostBinding | undefined, name: string): boolean {
  return (
    host !== undefined &&
    hostTool(host, name).ops.some(({ path }) => host.binding.served.has(path.join('.')))
  );
}

function toolCall(tool: FederatedApiTool, args: Record<string, unknown>): ToolApiCall | undefined {
  const op = chosenApiOperation(tool, args);
  if (op === undefined) return undefined;
  const fields = operationFields(tool, args);
  return toolRow(tool.name)?.projectHost?.answer === 'uploaded-file'
    ? uploadReadCall(op, fields)
    : { op, fields };
}

async function runBrainOperation(
  tool: FederatedApiTool,
  args: Record<string, unknown>,
  projectId: string | undefined,
  binding: V1Binding,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const chosen = toolCall(tool, args);
  if (chosen === undefined)
    return toolResult({
      error: { code: 'invalid-arguments', message: 'Unknown op.', retryable: false },
    });
  if (chosen.refused !== undefined) return chosen.refused;
  const run = ({ op, fields }: ToolApiStep) =>
    callApiOperation(
      op,
      {
        ...fields,
        ...(op.takesProject && projectId !== undefined ? { brainId: projectId } : {}),
      },
      binding,
      signal,
      (error, read) =>
        projectId === undefined
          ? apiCallFailed(error, read)
          : apiCallFailed(
              error,
              read,
              { api: 'the brain API', service: 'the brain server', routeMessages: true },
              { tool: tool.name, route: op.path.join('.'), project: projectId },
            ),
    );
  return runToolApiCall(chosen, run);
}

export function runApiToolOperation(
  name: string,
  args: Record<string, unknown>,
  projectId: string | undefined,
  call: V1Binding['call'],
  signal: AbortSignal,
): Promise<CallToolResult> {
  return runBrainOperation(requiredGeneratedTool(name), args, projectId, { call }, signal);
}

async function runOnHost(
  name: HostedGeneratedTool,
  tool: FederatedApiTool,
  args: Record<string, unknown>,
  context: ServerContext,
  host: BrainHostBinding,
  signal: AbortSignal,
  identity: SessionIdentity | undefined,
): Promise<CallToolResult> {
  const run = (input: Record<string, unknown>) =>
    runBrainOperation(
      tool,
      input,
      host.projectId,
      identity === undefined
        ? host.binding
        : {
            ...host.binding,
            call: (call) => host.binding.call({ ...call, identity: identity(context) }),
          },
      requestSignal(context, signal),
    );
  const result = await run(args);
  const answer = toolRow(name)?.projectHost?.answer;
  if (answer === 'links-budget') return linksPageThatFits(result, args, run);
  return answer === 'uploaded-file'
    ? withSmallImage(uploadReadAnswer(result, args, 'project'), args, host.fileReads)
    : result;
}

async function linksPageThatFits(
  result: CallToolResult,
  args: Record<string, unknown>,
  run: (input: Record<string, unknown>) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  let answered = result;
  let limit = Number.POSITIVE_INFINITY;
  for (;;) {
    const fitted = withinLinksBudget(answered);
    const kept = entriesKeptAfterCut(answered, fitted);
    if (kept === undefined) return fitted;
    if (kept === 0 || kept >= limit || !isPublicApiAnswerObject(args.op))
      return FIRST_ENTRY_TOO_LARGE;
    limit = kept;
    answered = await run({ ...args, op: { ...args.op, limit } });
  }
}

export type BrainToolDoor = (
  args: Record<string, unknown>,
  context: ServerContext,
) => Promise<CallToolResult> | undefined;

function unservedOp(name: HostedGeneratedTool, kind: string) {
  const advice = toolRow(name)?.unservedOpAdvice;
  const said = typeof advice === 'string' ? advice : advice?.[kind];
  return toolResult({
    error: {
      code: 'not-implemented',
      message: `\`${kind}\` is not available on this connection, so nothing ran.${said === undefined ? '' : ` ${said}`}`,
      retryable: false,
    },
  });
}

export function registerGeneratedBrainTool(
  mcp: McpServer,
  host: BrainHostBinding | undefined,
  name: HostedGeneratedTool,
  signal: AbortSignal,
  identity?: SessionIdentity,
  door?: BrainToolDoor,
): void {
  if (door === undefined && (host === undefined || !servesTool(host, name))) return;
  const tool = hostTool(host, name);
  mcp.registerTool(
    name,
    tool.config,
    async (args: Record<string, unknown>, context: ServerContext) => {
      const refusal = await toolBrainRefusal(
        context,
        typeof args.brain === 'string' ? args.brain : undefined,
      );
      if (refusal) return toolResult({ error: refusal });
      const opened = door?.(args, context);
      if (opened !== undefined) return opened;
      const chosen = toolCall(tool, args);
      const op = chosen?.refused === undefined ? chosen?.op : undefined;
      if (op !== undefined && (host === undefined || !host.binding.served.has(op.path.join('.'))))
        return unservedOp(name, op.op);
      if (host === undefined) return unservedOp(name, String(chosenOpKind(args)));
      return runOnHost(name, tool, args, context, host, signal, identity);
    },
  );
}
