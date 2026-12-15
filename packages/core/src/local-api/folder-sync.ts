import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { FolderSyncPauseSchema, FolderSyncSchema } from '../schemas/folder-sync.ts';
import { localServer } from './admission.ts';

export const FOLDER_SYNC_SWITCH_TIMEOUT_MS = 4 * 60_000;

const ConfirmedRepositoryBranchSchema = z.strictObject({
  path: z.string().meta({
    description: 'Repository path relative to the folder. An empty string means the folder itself.',
  }),
  branch: z.string().min(1).meta({
    description: 'The branch the repository had checked out when the switch was confirmed.',
  }),
});

const FolderSyncSwitchRequestSchema = z.strictObject({
  branch: z.string().min(1).optional().meta({
    description:
      'Expected branch for every repository. Omit this field to sync each repository’s current branch.',
  }),
  repositories: z.array(ConfirmedRepositoryBranchSchema).min(1).optional().meta({
    description:
      'Repositories and branches at confirmation time. The switch requires an exact match with the current folder.',
  }),
});

const FolderSyncSwitchSuccessSchema = z.strictObject({
  outcome: z.literal('switched'),
  folderSync: FolderSyncSchema.meta({ description: 'Folder sync after the switch.' }),
});

export const FolderSyncSwitchRefusalSchema = z
  .discriminatedUnion('reason', [
    z
      .object({
        reason: z.literal('blocked_by_git'),
        retryable: z.literal(false),
        pauses: z.array(FolderSyncPauseSchema).meta({
          description: 'What has to be ended in Git before the brain can switch.',
        }),
        description: z.string().meta({ description: 'The reasons as one English sentence.' }),
      })
      .meta({
        id: 'LocalFolderSyncBlockedByGitRefusal',
        description:
          'Git prevents branch selection, for example during a merge or with a detached HEAD. No changes were applied.',
      }),
    z
      .object({
        reason: z.literal('not_checked_out'),
        retryable: z.literal(false),
        branch: z.string().min(1).meta({
          description: 'A branch the request expected that is no longer checked out.',
        }),
        checkedOutBranches: z.array(z.string().min(1).nullable()).meta({
          description:
            'Current branch for each repository, sorted by path. A `null` value means no branch is checked out.',
        }),
      })
      .meta({
        id: 'LocalFolderSyncNotCheckedOutRefusal',
        description: 'A repository switched branches. No changes were applied.',
      }),
  ])
  .meta({
    id: 'LocalFolderSyncSwitchRefusal',
    description:
      '`blocked_by_git` means Git prevents branch selection. `not_checked_out` means the expected branch is no longer checked out. Neither error changes the folder.',
  });

export type FolderSyncSwitchRefusal = z.infer<typeof FolderSyncSwitchRefusalSchema>;
export type KnownFolderSyncSwitchRefusal = z.input<typeof FolderSyncSwitchRefusalSchema>;

const getFolderSync = procedure(
  {
    method: 'GET',
    path: '/v1/local/folder-sync',
    operationId: 'local_folderSync_get',
    summary: 'Read the folder sync state',
    description:
      'Returns the sync status, the branch in sync and each repository’s current branch. A server without a folder returns `syncing` and an empty repository list.',
    tags: ['Folder sync'],
  },
  { permission: localServer('ingress'), stability: 'beta', effect: 'read' },
).output(FolderSyncSchema);

const switchFolderSync = procedure(
  {
    method: 'POST',
    path: '/v1/local/folder-sync/switch',
    operationId: 'local_folderSync_switch',
    summary: 'Sync the checked-out branch',
    description:
      'Syncs each repository with its current branch. OpenKnowledge merges edits made while sync was paused. If the branch lacks a document, sync removes it unless you edited it during the pause. In that case, sync writes your edits to the folder.\n\nIf you removed the repository, sync resumes with the current folder. A detached HEAD returns `409` `FOLDER_SYNC_BLOCKED_BY_GIT`, and an unexpected branch `409` `FOLDER_SYNC_NOT_CHECKED_OUT`.',
    tags: ['Folder sync'],
  },
  { permission: localServer('ingress'), stability: 'beta', effect: 'action' },
)
  .errors(causes('FOLDER_SYNC_BLOCKED_BY_GIT', 'FOLDER_SYNC_NOT_CHECKED_OUT'))
  .input(FolderSyncSwitchRequestSchema)
  .output(FolderSyncSwitchSuccessSchema);

export const localFolderSyncContract = {
  get: getFolderSync,
  switch: switchFolderSync,
};
