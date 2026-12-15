import {
  FOLDER_SYNC_WAIT_SECONDS,
  type FolderSyncReply,
  type FolderSyncRequest,
} from '@inkeep/openknowledge-core/background-host/control/folder-sync';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  bindFolderBranch,
  createFromFolderBranch,
  syncFolderBranch,
} from '../generated/extras/brains-folder-sync.ts';
import type { HandWrittenContext } from '../generated/extras/types.ts';
import { toolResult } from '../shared/tool-result.ts';
import { toolError } from './forward.ts';
import { projectCallFailed } from './relay.ts';
import type { FederatedBrains } from './types.ts';

const NO_BACKGROUND_PROCESS =
  'This connection does not reach the background process, which syncs folders, so nothing ran. Use the `mcp` command of the OpenKnowledge CLI without `--port`, or the CLI itself, on the computer that holds the folder.';

const folderSyncOp = z.discriminatedUnion('kind', [
  createFromFolderBranch,
  bindFolderBranch,
  syncFolderBranch,
]);

type FolderSyncOp = z.infer<typeof folderSyncOp>;

type Prepared<T> =
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'answered'; readonly result: CallToolResult };

const answered = (result: CallToolResult) => ({ kind: 'answered', result }) as const;

async function cloudBrainOf(
  projects: FederatedBrains,
  selector: string,
): Promise<Prepared<string>> {
  const resolved = await projects.resolve?.(selector);
  if (resolved === undefined)
    return answered(
      toolError('cloud-brain-required', `No Cloud brain named ${selector} was found.`),
    );
  if (!resolved.ok) return answered(toolResult({ error: resolved.error }));
  const { projectId } = resolved.project;
  if (projectId === undefined)
    return answered(
      toolError(
        'cloud-brain-required',
        `${selector} is a brain on this computer, not a Cloud brain. Name a Cloud brain.`,
      ),
    );
  return { kind: 'ready', value: projectId };
}

async function requestOf(
  projects: FederatedBrains,
  op: FolderSyncOp,
  selector: string | undefined,
): Promise<Prepared<FolderSyncRequest>> {
  const waitMs = (op.waitSeconds ?? FOLDER_SYNC_WAIT_SECONDS.default) * 1000;
  switch (op.kind) {
    case 'create_from_folder':
      return {
        kind: 'ready',
        value: {
          kind: op.kind,
          folder: op.folder,
          uploadConsent: op.uploadConsent === true,
          waitMs,
          ...(op.name === undefined ? {} : { name: op.name }),
          ...(op.alias === undefined ? {} : { alias: op.alias }),
          ...(op.workspaceId === undefined ? {} : { workspaceId: op.workspaceId }),
        },
      };
    case 'bind_folder': {
      if (selector === undefined)
        return answered(
          toolError(
            'invalid-arguments',
            'bind_folder needs `brain`: the Cloud brain to sync the folder with. Nothing ran.',
          ),
        );
      const found = await cloudBrainOf(projects, selector);
      if (found.kind === 'answered') return found;
      return {
        kind: 'ready',
        value: {
          kind: op.kind,
          folder: op.folder,
          brainId: found.value,
          uploadConsent: op.uploadConsent === true,
          waitMs,
        },
      };
    }
    case 'sync_folder': {
      if (op.folder !== undefined && selector === undefined)
        return { kind: 'ready', value: { kind: op.kind, target: { folder: op.folder }, waitMs } };
      if (op.folder !== undefined || selector === undefined)
        return answered(
          toolError(
            'invalid-arguments',
            'sync_folder needs either `folder` or `brain`, not both. Nothing ran.',
          ),
        );
      const found = await cloudBrainOf(projects, selector);
      if (found.kind === 'answered') return found;
      return {
        kind: 'ready',
        value: { kind: op.kind, target: { brainId: found.value }, waitMs },
      };
    }
  }
}

function answer(reply: FolderSyncReply): CallToolResult {
  if (reply.kind === 'report') return toolResult(reply.report);
  const { kind: _kind, code, message, retryable, ...data } = reply;
  return toolResult({
    error: {
      code,
      message,
      retryable,
      ...(Object.keys(data).length === 0 ? {} : { data }),
    },
  });
}

async function folderSync(
  projects: FederatedBrains,
  args: Record<string, unknown>,
  op: FolderSyncOp,
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (projects.folderSync === undefined)
    return toolError('gateway-unavailable', NO_BACKGROUND_PROCESS);
  try {
    const request = await requestOf(
      projects,
      op,
      typeof args.brain === 'string' ? args.brain : undefined,
    );
    if (request.kind === 'answered') return request.result;
    return answer(await projects.folderSync(request.value, signal));
  } catch (error) {
    return projectCallFailed('brains', error, false, signal);
  }
}

export async function runBrainsFolderSync(
  args: Record<string, unknown>,
  { projects, signal, relay, client }: HandWrittenContext,
): Promise<CallToolResult> {
  const parsed = folderSyncOp.safeParse(args.op);
  if (!parsed.success)
    return toolError(
      'invalid-arguments',
      `${String((args.op as { kind?: unknown } | undefined)?.kind)} was sent invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(op)'}: ${issue.message}`).join('; ')}. Nothing ran.`,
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
    return relay.withFallback((owned) => folderSync(owned, args, parsed.data, signal));
  return folderSync(projects, args, parsed.data, signal);
}
