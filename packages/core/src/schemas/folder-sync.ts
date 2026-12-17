import { z } from 'zod';
import { responseEnum } from '../public-api/response-enum.ts';
import { responseUnion, type UnknownVariant } from '../public-api/response-union.ts';

export const FOLDER_SYNC_MAX_REPOSITORIES = 64;

const FOLDER_SYNC_PAUSE_KINDS = [
  'lock_unreadable',
  'mismatch',
  'detached',
  'ref_missing',
  'repository_changed',
  'git_removed',
  'busy',
  'unreadable',
  'submodule',
] as const;
export type FolderSyncPauseKind = (typeof FOLDER_SYNC_PAUSE_KINDS)[number];

const FolderSyncPauseKindSchema = responseEnum(FOLDER_SYNC_PAUSE_KINDS, {
  description:
    '`lock_unreadable`: unreadable saved branch setting. `mismatch`: different branch checked out. `detached`: none checked out. `ref_missing`: saved branch gone. `repository_changed`: repository replaced. `git_removed`: repository removed during pause. `busy`: Git operation underway. `unreadable`: unreadable Git metadata. `submodule`: folder contains a Git submodule.',
});

const repositoryPath = z.string().meta({
  description: 'Repository path relative to the brain folder. Empty for the brain folder itself.',
});
const lockedBranch = z.string().min(1).nullable().meta({
  description: 'Branch selected for sync, or `null` if none is locked.',
});
const checkedOutBranch = z.string().min(1).nullable().meta({
  description: 'Current Git branch, or `null` if none is checked out.',
});

export const FolderSyncRepositorySchema = z
  .object({
    path: repositoryPath,
    lockedBranch,
    checkedOutBranch,
  })
  .meta({ id: 'LocalFolderSyncRepository' });
export type FolderSyncRepository = z.infer<typeof FolderSyncRepositorySchema>;

export const FolderSyncPauseSchema = z
  .object({
    kind: FolderSyncPauseKindSchema,
    path: repositoryPath,
    lockedBranch,
    checkedOutBranch,
  })
  .meta({ id: 'LocalFolderSyncPause' });
export type FolderSyncPause = z.infer<typeof FolderSyncPauseSchema>;
export type KnownFolderSyncPause = z.input<typeof FolderSyncPauseSchema>;

const KNOWN_PAUSE_KINDS = new Set<string>(FOLDER_SYNC_PAUSE_KINDS);

export function isKnownFolderSyncPause(pause: FolderSyncPause): pause is KnownFolderSyncPause {
  return KNOWN_PAUSE_KINDS.has(pause.kind);
}

const repositories = z.array(FolderSyncRepositorySchema).max(FOLDER_SYNC_MAX_REPOSITORIES).meta({
  description: 'Git repositories in the brain folder, sorted by path.',
});

export const FOLDER_SYNC_ACTIONS = ['switch', 'resume'] as const;
export type FolderSyncAction = (typeof FOLDER_SYNC_ACTIONS)[number];

export const FolderSyncSchema = responseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('syncing').meta({
          description: 'Sync is not paused. A server without a folder also reports this state.',
        }),
        repositories,
      })
      .meta({
        id: 'LocalSyncingFolderSync',
        description:
          'No Git issue is pausing folder sync. This does not indicate a cloud connection.',
      }),
    z
      .object({
        kind: z
          .literal('paused')
          .meta({ description: 'Sync has stopped for the reasons in `pauses`.' }),
        repositories,
        pauses: z
          .array(FolderSyncPauseSchema)
          .min(1)
          .max(FOLDER_SYNC_MAX_REPOSITORIES)
          .meta({ description: 'Why folder sync is paused, one entry per cause.' }),
        action: responseEnum(FOLDER_SYNC_ACTIONS, {
          description:
            'Use `switch` to sync the branch currently checked out in each repository. Use `resume` to continue syncing after removing a repository.',
        })
          .nullable()
          .meta({
            description:
              'Available recovery action, or `null` if you need to resolve an issue in Git first, such as a detached HEAD or a merge in progress.',
          }),
      })
      .meta({
        id: 'LocalPausedFolderSync',
        description:
          'Sync is paused. Check `pauses` for the causes and `action` for the next step.',
      }),
  ]),
  { id: 'LocalFolderSync' },
);
export type FolderSync = Exclude<z.output<typeof FolderSyncSchema>, UnknownVariant>;
export type KnownFolderSync = z.input<typeof FolderSyncSchema>;
