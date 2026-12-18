import { z } from 'zod';
import { responseEnum } from '../public-api/response-enum.ts';
import { responseUnion } from '../public-api/response-union.ts';

export const FOLDER_SYNC_MAX_REPOSITORIES = 64;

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

function pause<Kind extends string>(kind: Kind, id: string, description: string) {
  return FolderSyncRepositorySchema.extend({
    kind: z.literal(kind).meta({ description }),
  }).meta({ id, description });
}

const pauseVariants = z.discriminatedUnion('kind', [
  pause('lock_unreadable', 'LocalUnreadableLockPause', 'Unreadable saved branch setting.'),
  pause('mismatch', 'LocalBranchMismatchPause', 'Different branch checked out.'),
  pause('detached', 'LocalDetachedHeadPause', 'No branch checked out.'),
  pause('ref_missing', 'LocalMissingBranchPause', 'Saved branch missing.'),
  pause('repository_changed', 'LocalRepositoryChangedPause', 'Repository replaced.'),
  pause('git_removed', 'LocalGitRemovedPause', 'Repository removed during pause.'),
  pause('busy', 'LocalGitBusyPause', 'Git operation underway.'),
  pause('unreadable', 'LocalUnreadableGitPause', 'Unreadable Git metadata.'),
  pause('submodule', 'LocalSubmodulePause', 'Git submodule present.'),
]);
const PauseReplySchema = responseUnion(pauseVariants, {
  id: 'LocalFolderSyncPause',
  description: 'What prevents this repository from syncing.',
});
export type KnownFolderSyncPause = z.input<typeof PauseReplySchema>;
export type FolderSyncPauseKind = KnownFolderSyncPause['kind'];

const KNOWN_PAUSE_KINDS = new Set<string>(
  pauseVariants.options.map(({ shape }) => shape.kind.value),
);

export const FolderSyncPauseSchema = FolderSyncRepositorySchema.extend({
  kind: z.string().meta({
    description: pauseVariants.options
      .map(({ shape: { kind } }) => `\`${kind.value}\` ${kind.description}`)
      .join('\n\n'),
    examples: [...KNOWN_PAUSE_KINDS],
  }),
});
export type FolderSyncPause = z.infer<typeof FolderSyncPauseSchema>;

export function isKnownFolderSyncPause(pause: FolderSyncPause): pause is KnownFolderSyncPause {
  return KNOWN_PAUSE_KINDS.has(pause.kind);
}

const repositories = z.array(FolderSyncRepositorySchema).max(FOLDER_SYNC_MAX_REPOSITORIES).meta({
  description: 'Git repositories in the brain folder, sorted by path.',
});

export const FOLDER_SYNC_ACTIONS = ['switch', 'resume'] as const;
export type FolderSyncAction = (typeof FOLDER_SYNC_ACTIONS)[number];

function pauses<Pause extends z.ZodType>(schema: Pause) {
  return z.array(schema).min(1).max(FOLDER_SYNC_MAX_REPOSITORIES).meta({
    description: 'Why folder sync is paused, one entry per cause.',
  });
}

const syncing = z
  .object({
    kind: z.literal('syncing').meta({
      description: 'Sync is not paused. A server without a folder also reports this state.',
    }),
    repositories,
  })
  .meta({
    id: 'LocalSyncingFolderSync',
    description: 'No Git issue is pausing folder sync. This does not indicate a cloud connection.',
  });
const paused = z
  .object({
    kind: z
      .literal('paused')
      .meta({ description: 'Sync has stopped for the reasons in `pauses`.' }),
    repositories,
    pauses: pauses(PauseReplySchema),
    action: responseEnum(FOLDER_SYNC_ACTIONS).nullable().meta({
      description:
        'Recovery action: `switch` (sync the currently checked-out branches), `resume` (continue after removing a repository), or `null` when a Git issue (such as detached HEAD or an active merge) must be fixed first.',
    }),
  })
  .meta({
    id: 'LocalPausedFolderSync',
    description: 'Sync is paused. Check `pauses` for the causes and `action` for the next step.',
  });
export const FolderSyncSchema = responseUnion(z.discriminatedUnion('kind', [syncing, paused]), {
  id: 'LocalFolderSync',
});
export type KnownFolderSync = z.input<typeof FolderSyncSchema>;

export const ReportedFolderSyncSchema = z.discriminatedUnion('kind', [
  syncing,
  paused.extend({ pauses: pauses(FolderSyncPauseSchema) }),
]);
export type FolderSync = z.output<typeof ReportedFolderSyncSchema>;
