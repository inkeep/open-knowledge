import type {
  PublicTrashDeleteAnswer,
  PublicTrashEntryAnswer,
  PublicTrashListAnswer,
  PublicTrashRestoreAnswer,
  TrashEmptyResult,
} from '@inkeep/openknowledge-core';
import { implement } from '@orpc/server';
import type { ResponseHeadersPluginContext } from '@orpc/server/plugins';
import {
  admitFolderSyncPathRequest,
  type FolderSyncPathAdmission,
} from '../folder-sync/refusal.ts';
import type { ContentTrashKind } from '../services/content-trash.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainHandlerOptions,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import { publicApiOperations } from './host.ts';
import type { LocalCallSemantics } from './local-call-semantics.ts';
import { localV1Routes } from './local-v1-routes.ts';
import { type OperationContext, runOperation } from './operations.ts';
import { localRequestAgent } from './request-agent-fields.ts';
import { withoutLocalCallSemantics } from './without-local-call-semantics.ts';

export interface TrashCaller {
  readonly context: OperationContext;
  readonly agent: ReturnType<typeof localRequestAgent>;
}

export type TrashPathKind = ContentTrashKind;

export interface TrashOperations {
  listTrash(
    input: {
      readonly cursor?: string;
      readonly limit: number;
      readonly includeTotalCount?: boolean;
    },
    caller: TrashCaller,
  ): Promise<PublicTrashListAnswer>;
  getTrashEntry(
    input: { readonly entryId: string },
    caller: TrashCaller,
  ): Promise<PublicTrashEntryAnswer>;
  restoreTrashEntry(
    input: { readonly entryId: string; readonly summary?: string },
    caller: TrashCaller,
  ): Promise<PublicTrashRestoreAnswer>;
  emptyTrash(caller: TrashCaller): Promise<TrashEmptyResult>;
  deleteTrashEntry(
    input: { readonly entryId: string },
    caller: TrashCaller,
  ): Promise<PublicTrashDeleteAnswer>;
}

export interface BrainTrashPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions {
  readonly operations: TrashOperations;
  readonly semantics?: LocalCallSemantics;
  readonly folderSync?: FolderSyncPathAdmission;
}

export function createBrainTrashPublicApi(options: BrainTrashPublicApiOptions) {
  const { operations } = options;
  const os = implement(localV1Routes.trash.contract).$context<
    BrainRequestContext & ResponseHeadersPluginContext
  >();
  const authorized = brainAuthorization(options);
  const api = os
    .use(authorized)
    .use(brainOwnership(options, { resource: 'brain' }))
    .use(options.semantics ?? withoutLocalCallSemantics);
  const callerOf = (
    context: OperationContext,
    effect: 'read' | 'write' = 'write',
  ): TrashCaller => ({
    context,
    agent: localRequestAgent(context.request, effect),
  });

  const router = os.router({
    brains: {
      trash: {
        list: api.brains.trash.list.handler(({ input, errors, context }) =>
          runOperation(errors, () =>
            operations.listTrash(
              {
                ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                limit: input.limit,
                includeTotalCount: input.includeTotalCount,
              },
              callerOf(context, 'read'),
            ),
          ),
        ),
        get: api.brains.trash.get.handler(({ input, errors, context }) =>
          runOperation(errors, () =>
            operations.getTrashEntry({ entryId: input.entryId }, callerOf(context, 'read')),
          ),
        ),
        delete: api.brains.trash.delete.handler(async ({ input, errors, context }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const caller = callerOf(context);
          return runOperation(errors, () =>
            operations.deleteTrashEntry({ entryId: input.entryId }, caller),
          );
        }),
        restore: api.brains.trash.restore.handler(async ({ input, errors, context }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const caller = callerOf(context);
          return runOperation(errors, () =>
            operations.restoreTrashEntry(
              {
                entryId: input.entryId,
                ...(input.summary === undefined ? {} : { summary: input.summary }),
              },
              caller,
            ),
          );
        }),
        empty: api.brains.trash.empty.handler(async ({ errors, context }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          const caller = callerOf(context);
          return runOperation(errors, () => operations.emptyTrash(caller));
        }),
      },
    },
  });
  const handler = createBrainPublicApiHandler(router, authorized, brainHandlerOptions(options));
  return publicApiOperations(handler);
}
