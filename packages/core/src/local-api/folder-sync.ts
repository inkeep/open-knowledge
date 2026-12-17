import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { FolderSyncSchema } from '../schemas/folder-sync.ts';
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
  { permission: localServer('ingress'), stability: 'stable', effect: 'read' },
).output(FolderSyncSchema);

const switchFolderSync = procedure(
  {
    method: 'POST',
    path: '/v1/local/folder-sync/switch',
    operationId: 'local_folderSync_switch',
    summary: 'Sync the checked-out branch',
    description:
      'Syncs each repository with its current branch and returns the folder sync state. OpenKnowledge merges edits made while sync was paused. If the branch lacks a document, sync removes it unless you edited it during the pause. In that case, sync writes your edits to the folder.\n\nIf you removed the repository, sync resumes with the current folder. A detached HEAD returns `409` `FOLDER_SYNC_BLOCKED_BY_GIT`, and an unexpected branch `409` `FOLDER_SYNC_NOT_CHECKED_OUT`.',
    tags: ['Folder sync'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'action' },
)
  .errors(causes('FOLDER_SYNC_BLOCKED_BY_GIT', 'FOLDER_SYNC_NOT_CHECKED_OUT'))
  .input(FolderSyncSwitchRequestSchema)
  .output(FolderSyncSchema);

export const localFolderSyncContract = {
  get: getFolderSync,
  switch: switchFolderSync,
};
