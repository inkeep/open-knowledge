import {
  type CreateLocalBrainReply,
  isTransientStartFailure,
} from '@inkeep/openknowledge-core/background-host/control/local-brain-create';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { type CreateLocalOp, createLocalBranch } from '../generated/extras/brains-create-local.ts';
import type { HandWrittenContext } from '../generated/extras/types.ts';
import { toolResult } from '../shared/tool-result.ts';
import { toolError } from './forward.ts';
import { projectCallFailed } from './relay.ts';
import type { FederatedBrains } from './types.ts';

const NO_BACKGROUND_PROCESS =
  'This connection does not reach the background process, which makes local brains, so nothing ran. Use the `mcp` command of the OpenKnowledge CLI without `--port`, or the CLI itself, on the computer that holds the folder.';

function refusal(reply: Extract<CreateLocalBrainReply, { kind: 'refused' }>): CallToolResult {
  switch (reply.reason) {
    case 'open-failed':
      return reply.failure !== undefined && isTransientStartFailure({ kind: reply.failure })
        ? toolError('brain-busy', reply.message, true)
        : toolError('brain-open-failed', reply.message, false);
    case 'folder-check-unavailable':
      return toolError(reply.reason, reply.message, true);
    default:
      return toolError(reply.reason, reply.message, false);
  }
}

function answer(reply: CreateLocalBrainReply): CallToolResult {
  switch (reply.kind) {
    case 'created':
      return toolResult({ result: reply.kind, folder: reply.brain.folder, brain: reply.brain });
    case 'already-a-brain':
      return toolResult({
        result: reply.kind,
        folder: reply.brain.folder,
        brain: reply.brain,
        ...(reply.message === undefined ? {} : { message: reply.message }),
      });
    case 'opening':
      return toolResult({
        result: reply.kind,
        folder: reply.folder,
        ...(reply.brain === undefined ? {} : { brain: reply.brain }),
        message: reply.message,
      });
    case 'refused':
      return refusal(reply);
  }
}

async function createLocal(
  projects: FederatedBrains,
  { source, folder, name }: CreateLocalOp,
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (projects.createLocalBrain === undefined)
    return toolError('gateway-unavailable', NO_BACKGROUND_PROCESS);
  try {
    return answer(
      await projects.createLocalBrain({ source, folder, ...(name === undefined ? {} : { name }) }),
    );
  } catch (error) {
    return projectCallFailed('brains', error, false, signal);
  }
}

export async function runBrainsCreateLocal(
  args: Record<string, unknown>,
  { projects, signal, relay, client }: HandWrittenContext,
): Promise<CallToolResult> {
  const parsed = createLocalBranch.safeParse(args.op);
  if (!parsed.success)
    return toolError(
      'invalid-arguments',
      `create_local needs \`source\` (new or existing) and \`folder\`, with an optional \`name\`: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(op)'}: ${issue.message}`).join('; ')}. Nothing ran.`,
    );
  const relayed = await relay?.call({
    tool: 'brains',
    arguments: args,
    client,
    readOnly: false,
    signal,
  });
  if (relayed) return relayed;
  if (relay?.withFallback)
    return relay.withFallback((owned) => createLocal(owned, parsed.data, signal));
  return createLocal(projects, parsed.data, signal);
}
