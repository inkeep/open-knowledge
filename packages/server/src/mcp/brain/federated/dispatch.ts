import type { CallToolResult } from '@modelcontextprotocol/server';
import { brainToolDefinitions } from '../definitions.ts';
import type { HandWrittenRunner } from '../generated/extras/types.ts';
import { chosenExtra, type FederatedApiTool, generatedTool } from '../generated/tools/assemble.ts';
import { chosenApiOperation } from '../generated/tools/operations.ts';
import { qualifiedName } from '../shared/brain.ts';
import type { SkillsHintRequest } from '../shared/skills-hint.ts';
import { forwardedToolFailure, toolResult } from '../shared/tool-result.ts';
import { fillRelayedBrainAnswer } from './answers.ts';
import { runBrainsDelete } from './brain-delete.ts';
import { FederatedBrainError } from './errors.ts';
import { runBrainsFolderSync } from './folder-sync-ops.ts';
import { cancelledBeforeSending } from './forward.ts';
import { runBrainsCreateLocal } from './local-brain-create.ts';
import { projectCallFailed, brainsUnavailable as relayedBrainsUnavailable } from './relay.ts';
import { resolveFederated } from './resolve.ts';
import type {
  FederatedBrain,
  FederatedBrains,
  FederatedRelay,
  ForwardedToolCall,
} from './types.ts';

function brainsUnavailable(error: unknown) {
  if (error instanceof FederatedBrainError) return toolResult({ error: error.detail });
  return relayedBrainsUnavailable(error);
}

export function isReadOnlyTool(tool: string, args: Record<string, unknown>): boolean {
  const generated = generatedTool(tool);
  const operation = generated === undefined ? undefined : chosenApiOperation(generated, args);
  if (operation !== undefined) return operation.read;
  return (
    brainToolDefinitions().find((definition) => definition.name === tool)?.config.annotations
      .readOnlyHint === true
  );
}

export async function listBrainsCall(
  projects: FederatedBrains,
  args: Record<string, unknown>,
  relayed?: () => Promise<CallToolResult | undefined>,
  relay?: FederatedRelay,
): Promise<CallToolResult> {
  const relayedList = await relayed?.();
  if (relayedList) return relayedList;
  if (relay?.withFallback) return relay.withFallback((owned) => listBrainsCall(owned, args));
  if (typeof args.brain !== 'string') return listFederatedBrains(projects);
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(projects, args.brain);
  } catch (error) {
    return brainsUnavailable(error);
  }
  if (!resolved.ok) return toolResult({ error: resolved.error });
  const pinned = resolved.project;
  return listFederatedBrains({ ...projects, current: async () => pinned });
}

export async function listFederatedBrains(projects: FederatedBrains) {
  try {
    const pinned = await projects.current?.().catch(() => undefined);
    const listed = (await projects.list({ fresh: true }))
      .map((project) => ({
        id: project.projectId ?? project.id,
        name: project.name,
        displayName: project.displayName ?? project.name,
        ...(project.description ? { description: project.description } : {}),
        qualifiedName: qualifiedName(project),
        ...(project.url === undefined ? {} : { url: project.url }),
        ...(project.id === pinned?.id ? { pinned: true as const } : {}),
        ...(project.id === pinned?.id && pinned.folder ? { folder: pinned.folder } : {}),
      }))
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
    const notices = projects.notices?.() ?? [];
    return toolResult(
      notices.length > 0 ? { brains: listed, notices: [...notices] } : { brains: listed },
    );
  } catch (error) {
    return brainsUnavailable(error);
  }
}

const runBrainsList: HandWrittenRunner = (args, { projects, signal, relay, client }) =>
  listBrainsCall(
    projects,
    args,
    async () =>
      relay?.call({
        tool: 'brains',
        arguments: typeof args.brain === 'string' ? { brain: args.brain } : {},
        client,
        readOnly: true,
        signal,
      }),
    relay,
  );

const runners = {
  list: runBrainsList,
  createLocal: runBrainsCreateLocal,
  folderSync: runBrainsFolderSync,
  delete: runBrainsDelete,
};

export function boundExtraRunner(tool: FederatedApiTool, args: Record<string, unknown>) {
  return chosenExtra(tool, args)?.bind?.(runners);
}

export async function dispatchFederatedTool(
  projects: FederatedBrains,
  call: Omit<ForwardedToolCall, 'readOnly' | 'skillsHint'> & { readonly readOnly?: boolean },
  skillsHintFor?: (project: FederatedBrain) => Promise<SkillsHintRequest>,
): Promise<CallToolResult> {
  const tool = generatedTool(call.tool);
  const run = tool && boundExtraRunner(tool, call.arguments);
  if (run) return run(call.arguments, { projects, signal: call.signal });
  const selector = typeof call.arguments.brain === 'string' ? call.arguments.brain : undefined;
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(projects, selector);
  } catch (error) {
    const result = brainsUnavailable(error);
    const refusal = result.structuredContent.error;
    return call.tool === 'exec' && refusal.code === 'rate-limited'
      ? forwardedToolFailure(call.tool, refusal, true)
      : result;
  }
  if (!resolved.ok) {
    const { error } = resolved;
    const about = (projects.notices?.(selector) ?? []).filter(
      (notice) => !error.message.includes(notice),
    );
    const message = [error.message, ...about].join(' ');
    return withNotices(toolResult({ error: { ...error, message } }), projects, message);
  }
  const readOnly = call.readOnly ?? isReadOnlyTool(call.tool, call.arguments);
  const project = resolved.project;
  const result = await Promise.resolve(skillsHintFor?.(project))
    .then((skillsHint) =>
      call.signal.aborted
        ? cancelledBeforeSending(call.tool)
        : projects.call(project, {
            tool: call.tool,
            readOnly,
            arguments: { ...call.arguments, brain: qualifiedName(project) },
            client: call.client,
            identity: call.identity,
            ...(skillsHint && { skillsHint }),
            signal: call.signal,
          }),
    )
    .catch((error: unknown) => projectCallFailed(call.tool, error, readOnly, call.signal));
  return withNotices(fillRelayedBrainAnswer(call.tool, result, call.arguments), projects);
}

function withNotices(result: CallToolResult, projects: FederatedBrains, said = ''): CallToolResult {
  const notices = (projects.takeNotices?.() ?? []).filter((notice) => !said.includes(notice));
  return notices.length > 0
    ? { ...result, content: [...result.content, { type: 'text', text: notices.join(' ') }] }
    : result;
}
