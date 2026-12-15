import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import {
  type ErrorName,
  isErrorName,
  isPublicApiAnswerObject,
  replyWarnings,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainDeleteRefusal, BrainDeletion } from '@inkeep/openknowledge-core/shell-bridge';
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  BRAINS_DELETE,
  type BrainsDeleteAnswer,
  type BrainsDeleteOp,
  brainsDeleteBranch,
} from '../generated/extras/brains-delete.ts';
import type { HandWrittenContext } from '../generated/extras/types.ts';
import { LOCAL_BRAIN_SCOPE, namesLocalBrain, qualifiedName } from '../shared/brain.ts';
import { toolErrorSchema } from '../shared/schemas.ts';
import { toolResult } from '../shared/tool-result.ts';
import { cancelledBeforeSending, toolError } from './forward.ts';
import { projectCallFailed } from './relay.ts';
import { resolveFederated } from './resolve.ts';
import type { FederatedBrain, FederatedBrains, SyncedFolder, SyncStopRefusal } from './types.ts';

const NO_BACKGROUND_PROCESS =
  'This connection does not reach the background process, which deletes brains on this computer, so nothing ran. Use the `mcp` command of the OpenKnowledge CLI without `--port`, or the CLI itself, on the computer that holds the brain.';

const LOCAL_REFUSAL_CODES = {
  'not-deleted': ['brain-not-deleted', true],
  busy: ['concurrent-operation', true],
  'cloud-move-incomplete': ['cloud-move-incomplete', false],
  'cloud-move-status-unknown': ['cloud-move-status-unknown', false],
  'folder-not-confirmed': ['folder-not-confirmed', false],
  'not-stopped': ['brain-not-stopped', true],
  'trash-refused': ['trash-refused', false],
  'trash-unavailable': ['trash-unavailable', false],
  'not-on-this-computer': ['not-on-this-computer', false],
} as const satisfies Record<BrainDeleteRefusal['reason'], readonly [ErrorName, boolean]>;

function answer(value: BrainsDeleteAnswer): CallToolResult {
  return toolResult(value);
}

function localAnswer(brainId: string, deletion: BrainDeletion): CallToolResult {
  if (deletion.kind === 'deleted') return answer({ brainId, folder: deletion.folder });
  if (
    deletion.refusal.reason === 'folder-not-confirmed' &&
    deletion.refusal.finding === 'no-folder'
  )
    return noFolderHere(brainId);
  const [code, retryable] = LOCAL_REFUSAL_CODES[deletion.refusal.reason];
  if (deletion.refusal.reason === 'not-deleted')
    return toolResult({
      error: {
        code,
        message: deletion.refusal.message,
        retryable,
        data: { folderMovedToTrash: deletion.refusal.folder?.outcome === 'moved_to_trash' },
      },
    });
  return toolError(code, deletion.refusal.message, retryable);
}

async function deleteLocal(
  projects: FederatedBrains,
  brain: FederatedBrain,
  moveFolderToTrash: boolean,
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (projects.deleteLocalBrain === undefined)
    return toolError('gateway-unavailable', NO_BACKGROUND_PROCESS);
  const brainId = DeviceBrainIdSchema.safeParse(brain.id);
  if (!brainId.success)
    return toolError(
      'not-on-this-computer',
      `${qualifiedName(brain)} is not a brain on this computer.`,
    );
  try {
    return localAnswer(
      brain.id,
      await projects.deleteLocalBrain({ brainId: brainId.data, moveFolderToTrash }),
    );
  } catch (error) {
    return projectCallFailed('brains', error, false, signal);
  }
}

function deletedBrainId(result: CallToolResult): string | undefined {
  const content = result.structuredContent;
  if (result.isError === true || !isPublicApiAnswerObject(content)) return undefined;
  return typeof content.brainId === 'string' ? content.brainId : undefined;
}

function withSyncTurnedOff(result: CallToolResult, path: string): CallToolResult {
  const content = result.structuredContent;
  const error = toolErrorSchema.safeParse(
    isPublicApiAnswerObject(content) ? content.error : undefined,
  );
  const failure = error.success ? error.data : undefined;
  const code = failure && isErrorName(failure.code) ? failure.code : 'api-unreadable';
  const { retryable: _retryable, ...data } = failure?.data ?? {};
  const advice =
    failure?.status === 412
      ? 'The Cloud brain changed workspaces. Review the brain and its workspace again before deciding whether to delete it.'
      : 'Check the Cloud brain and its workspace before taking further action.';
  return toolResult({
    error: {
      ...failure,
      code,
      message: `Folder sync for ${path} was turned off first. Cloud deletion was not confirmed (${code}). ${advice} The folder was not sent to the Trash. Do not repeat this request.`,
      retryable: false,
      data: { ...data, appliedNothing: false, folderSync: 'off' },
    },
  });
}

function syncRefused(reason: SyncStopRefusal): CallToolResult {
  const unsent = 'No Cloud delete request was sent.';
  switch (reason) {
    case 'busy':
      return toolError('concurrent-operation', `Another delete is in progress. ${unsent}`, true);
    case 'changed':
      return toolError(
        'folder-not-confirmed',
        `The folder binding changed. ${unsent} Review the current binding.`,
      );
    case 'not-stopped':
      return toolError('brain-not-stopped', `Folder sync did not stop. ${unsent}`, true);
    case 'cleanup-failed':
      return toolResult({
        error: {
          code: 'gateway-unavailable',
          message: `Folder sync stopped, but removing its local registration failed. ${unsent} Check the local folder before retrying.`,
          retryable: true,
          data: { appliedNothing: false, folderSync: 'off' },
        },
      });
  }
}

async function folderOutcome(folder: SyncedFolder) {
  switch (await folder.probe()) {
    case 'present':
      return 'kept' as const;
    case 'missing':
      return 'already_gone' as const;
    case 'changed':
    case 'unknown':
      return 'unconfirmed' as const;
  }
}

function noFolderHere(name: string): CallToolResult {
  return toolError(
    'invalid-arguments',
    `${name} has no folder on this computer, so there is nothing to move to the Trash. Nothing was deleted; delete it without \`moveFolderToTrash\`.`,
  );
}

function cloudOperation({ expectedWorkspaceId }: BrainsDeleteOp) {
  return expectedWorkspaceId === undefined
    ? { kind: 'delete' }
    : { kind: 'delete', expectedWorkspaceId };
}

async function deleteInCloud(
  projects: FederatedBrains,
  brain: FederatedBrain,
  op: BrainsDeleteOp,
  { signal, client, identity }: HandWrittenContext,
): Promise<CallToolResult> {
  const name = qualifiedName(brain);
  const synced = projects.syncedFolder?.(brain);
  const moveFolderToTrash = op.moveFolderToTrash === true;
  if (moveFolderToTrash && (synced === undefined || synced.path === null))
    return noFolderHere(name);
  if (moveFolderToTrash && synced?.moveToTrash === null)
    return toolError(
      'trash-unavailable',
      'OpenKnowledge cannot move folders to the Trash on this computer from here, so nothing was deleted. To delete the brain and keep its folder, delete it without moveFolderToTrash, then remove the folder yourself.',
    );

  const remove = async (): Promise<CallToolResult> => {
    let deleted: CallToolResult;
    try {
      deleted = signal.aborted
        ? cancelledBeforeSending('brains')
        : await projects.call(brain, {
            tool: 'brains',
            readOnly: false,
            arguments: { brain: name, op: cloudOperation(op) },
            client,
            identity,
            signal,
          });
    } catch (error) {
      deleted = projectCallFailed('brains', error, false, signal);
    }
    const brainId = deletedBrainId(deleted);
    if (brainId === undefined)
      return synced === undefined || synced.path === null
        ? deleted
        : withSyncTurnedOff(deleted, synced.path);
    if (synced === undefined || synced.path === null) return answer({ brainId, folder: null });
    const path = synced.path;
    if (!moveFolderToTrash || synced.moveToTrash === null)
      return answer({
        brainId,
        folder: { path, outcome: await folderOutcome(synced) },
      });
    const moved = await synced.moveToTrash().catch((error: unknown) => ({
      kind: 'not-moved' as const,
      detail: error instanceof Error ? error.message : 'The system Trash did not answer.',
    }));
    if (moved.kind === 'not-moved')
      return answer({
        brainId,
        folder: { path, outcome: await folderOutcome(synced) },
        ...replyWarnings([
          {
            code: 'folder_not_moved',
            detail: `The brain was deleted, but the move of ${path} to the Trash was not confirmed. ${moved.detail}`,
          },
        ]),
      });
    return answer({
      brainId,
      folder: { path, outcome: moved.kind === 'moved' ? 'moved_to_trash' : 'already_gone' },
    });
  };
  if (synced === undefined) return remove();
  try {
    return await synced.withSyncOff(remove, signal, syncRefused);
  } catch (error) {
    if (signal.aborted) return cancelledBeforeSending('brains');
    return projectCallFailed('brains', error, false, signal);
  }
}

async function deleteBrain(
  projects: FederatedBrains,
  selector: string,
  op: BrainsDeleteOp,
  context: HandWrittenContext,
): Promise<CallToolResult> {
  if (namesLocalBrain(selector) && projects.deleteLocalBrain === undefined)
    return toolError('gateway-unavailable', NO_BACKGROUND_PROCESS);
  if (projects.callApi !== undefined) {
    if (op.moveFolderToTrash === true) return noFolderHere(selector);
    const [{ runFederatedApiOperation }, { apiOperationsOf }] = await Promise.all([
      import('../generated/binding/cloud-api.ts'),
      import('../generated/tools/operations.ts'),
    ]);
    const ops = apiOperationsOf('brains').filter(
      ({ route }) => route.operationId === BRAINS_DELETE,
    );
    const deleted = await runFederatedApiOperation(
      { name: 'brains', ops },
      { brain: selector, op: cloudOperation(op) },
      projects,
      context.signal,
      undefined,
      context,
    );
    const brainId = deletedBrainId(deleted);
    return brainId === undefined ? deleted : answer({ brainId, folder: null });
  }
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(projects, selector, { purpose: 'delete' });
  } catch (error) {
    return projectCallFailed('brains', error, false, context.signal);
  }
  if (!resolved.ok) return toolResult({ error: resolved.error });
  if (context.signal.aborted) return cancelledBeforeSending('brains');
  const brain = resolved.project;
  if (brain.scope === LOCAL_BRAIN_SCOPE && op.expectedWorkspaceId !== undefined)
    return toolError(
      'invalid-arguments',
      'expectedWorkspaceId applies only to Cloud brains. Nothing was deleted.',
    );
  return brain.scope === LOCAL_BRAIN_SCOPE
    ? deleteLocal(projects, brain, op.moveFolderToTrash === true, context.signal)
    : deleteInCloud(projects, brain, op, context);
}

export async function runBrainsDelete(
  args: Record<string, unknown>,
  context: HandWrittenContext,
): Promise<CallToolResult> {
  const parsed = brainsDeleteBranch.safeParse(args.op);
  if (!parsed.success || typeof args.brain !== 'string')
    return toolError(
      'invalid-arguments',
      'delete needs `brain`, the brain to delete, and takes optional `expectedWorkspaceId` and `moveFolderToTrash`. Nothing ran.',
    );
  const { relay, client, signal } = context;
  if (signal.aborted) return cancelledBeforeSending('brains');
  const relayed = await relay?.call({
    tool: 'brains',
    arguments: args,
    client,
    readOnly: false,
    signal,
  });
  if (relayed) return relayed;
  const selector = args.brain;
  if (relay?.withFallback)
    return relay.withFallback((owned) => deleteBrain(owned, selector, parsed.data, context));
  return deleteBrain(context.projects, selector, parsed.data, context);
}
