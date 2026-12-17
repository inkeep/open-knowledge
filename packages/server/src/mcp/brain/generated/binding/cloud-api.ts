import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { fillRelayedBrainAnswer } from '../../federated/answers.ts';
import { boundExtraRunner, dispatchFederatedTool } from '../../federated/dispatch.ts';
import { cancelledBeforeSending } from '../../federated/forward.ts';
import { brainsUnavailable } from '../../federated/relay.ts';
import { resolveFederated } from '../../federated/resolve.ts';
import type { FederatedBrains, FederatedClient, FederatedRelay } from '../../federated/types.ts';
import { toolResult } from '../../shared/result.ts';
import { requestSignal } from '../../shared/run.ts';
import { toolErrorSchema } from '../../shared/schemas.ts';
import { cloudMcpApiTools, federatedApiTools, isBrainHostedOp } from '../definitions.ts';
import type { HandWrittenContext } from '../extras/types.ts';
import type { FederatedApiTool } from '../tools/assemble.ts';
import {
  chosenApiOperation,
  chosenOpKind,
  joinedSelectionRefusal,
  type OperationChoice,
  operationFields,
} from '../tools/operations.ts';
import { callApiOperation } from './run.ts';
import type { V1Binding } from './types.ts';

function cloudApiBinding(brains: FederatedBrains, client?: FederatedClient): V1Binding | undefined {
  const callApi = brains.callApi;
  if (!callApi) return undefined;
  return client?.name === undefined
    ? { call: (call) => callApi(call) }
    : { call: (call) => callApi({ ...call, identity: { ...call.identity, mcpClient: client } }) };
}

export async function runFederatedApiOperation(
  tool: OperationChoice,
  args: Record<string, unknown>,
  brains: FederatedBrains,
  signal: AbortSignal,
  relay?: FederatedRelay,
  caller: Pick<HandWrittenContext, 'client' | 'identity'> = {},
): Promise<CallToolResult> {
  const { name } = tool;
  const project = args.brain;
  const op = chosenApiOperation(tool, args);
  if (op === undefined)
    return toolResult({
      error: {
        code: 'invalid-arguments',
        message: `Unknown op ${String(chosenOpKind(args))}.`,
        retryable: false,
      },
    });
  const refusal = joinedSelectionRefusal(op, operationFields(tool, args));
  if (refusal !== undefined)
    return toolResult({ error: { code: 'invalid-request', message: refusal, retryable: false } });
  const label = tool.flat ? name : `${name} ${op.op}`;
  if (!op.takesProject && project !== undefined)
    return toolResult({
      error: {
        code: 'invalid-arguments',
        message: `${tool.flat ? name : op.op} takes no brain; remove \`brain\`.`,
        retryable: false,
      },
    });
  if (op.takesProject && op.projectScope === 'id' && project === undefined)
    return toolResult({
      error: {
        code: 'invalid-arguments',
        message: `${label} needs \`brain\`, the Cloud brain ID that \`list_my_shared\` gives for a shared document as \`brainId\`; brain names and aliases are refused.`,
        retryable: false,
      },
    });
  const relayed = await relay?.call({
    tool: name,
    arguments: args,
    client: caller.client,
    readOnly: op.read,
    signal,
  });
  if (relayed) return fillRelayedBrainAnswer(name, relayed, args, relay);
  if (relay?.withFallback)
    return relay.withFallback((owned) =>
      runFederatedApiOperation(tool, args, owned, signal, undefined, caller),
    );
  const binding = cloudApiBinding(brains, caller.client);
  if (!binding && isBrainHostedOp(name, args))
    return dispatchFederatedTool(brains, {
      tool: name,
      arguments: args,
      readOnly: op.read,
      client: caller.client,
      ...(caller.identity === undefined ? {} : { identity: caller.identity }),
      signal,
    });
  if (
    !binding &&
    brains.callAccount &&
    (!op.takesProject || (op.projectOptional && project === undefined))
  )
    return brains.callAccount({
      tool: name,
      arguments: args,
      readOnly: op.read,
      client: caller.client,
      ...(caller.identity === undefined ? {} : { identity: caller.identity }),
      signal,
    });
  if (!binding)
    return toolResult({
      error: {
        code: 'cloud-brain-required',
        message: `${label} works on OpenKnowledge Cloud only; connect to OpenKnowledge Cloud to use it.`,
        retryable: false,
      },
    });
  const fields = operationFields(tool, args);
  if (op.takesProject && op.projectScope === 'id')
    return callApiOperation(op, { ...fields, brainId: project }, binding, signal);
  if (!op.takesProject || (op.projectOptional && project === undefined))
    return callApiOperation(op, fields, binding, signal);
  const readExactId =
    name === 'brains' &&
    op.op === 'get' &&
    typeof project === 'string' &&
    isSafePathSegment(project);
  if (readExactId) {
    const answer = await callApiOperation(op, { ...fields, brainId: project }, binding, signal);
    const content = answer.structuredContent;
    if (
      !isPublicApiAnswerObject(content) ||
      toolErrorSchema.safeParse(content.error).data?.status !== 404
    )
      return answer;
  }
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(
      brains,
      typeof project === 'string' ? project : undefined,
      readExactId ? { exactIdMissing: true } : undefined,
    );
  } catch (error) {
    return brainsUnavailable(error);
  }
  if (!resolved.ok) return toolResult({ error: resolved.error });
  if (signal.aborted) return cancelledBeforeSending(name);
  return callApiOperation(op, { ...fields, brainId: resolved.project.id }, binding, signal);
}

export function runGeneratedTool(
  tool: FederatedApiTool,
  args: Record<string, unknown>,
  context: HandWrittenContext,
): Promise<CallToolResult> {
  const run = boundExtraRunner(tool, args);
  return run
    ? run(args, context)
    : runFederatedApiOperation(
        tool,
        args,
        context.projects,
        context.signal,
        context.relay,
        context,
      );
}

export function registerFederatedApiTools(
  mcp: McpServer,
  brains: FederatedBrains,
  signal: AbortSignal,
  relay?: FederatedRelay,
  cloudHosted?: true,
  clientOf?: (context: ServerContext) => FederatedClient | undefined,
): void {
  if (!cloudApiBinding(brains)) return;
  for (const tool of cloudHosted ? cloudMcpApiTools() : federatedApiTools)
    mcp.registerTool(
      tool.name,
      tool.config,
      (args: Record<string, unknown>, context: ServerContext) =>
        runGeneratedTool(tool, args, {
          projects: brains,
          signal: requestSignal(context, signal),
          relay,
          client: clientOf?.(context),
        }),
    );
}
