import { lstat } from 'node:fs/promises';
import type { TrashItemRefusalReason } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  type ControlConnection,
  ControlError,
  DeleteLocalBrainRequestSchema,
  TRASH_BRAIN_FOLDER_ASK,
  TrashBrainFolderAnswerSchema,
} from '@inkeep/openknowledge-core/server';
import type { AppliedSettingsChange } from '@inkeep/openknowledge-core/settings';
import type {
  BrainDeleteRefusal,
  BrainDeleteRequest,
  BrainDeletion,
  DeletedBrainFolder,
} from '@inkeep/openknowledge-core/shell-bridge';
import {
  aliasBase,
  type BrainConversion,
  type BrainDirectoryComparison,
  isConversionOf,
  type LocalBrainLookup,
  type RetainedBrainState,
  recordedBrainConversion,
  removeLocalBrain,
} from '@inkeep/openknowledge-local-brain';
import { BRAIN_CHECK_BOUND_MS, type BrainCheckOutcome } from '../../brain-checks/ask.ts';
import type { FolderCheckAnswer, FolderPlace } from '../../brain-checks/questions.ts';
import type { BrainHoldOff, BrainServerTargetSpec, BrainSupervisor } from './supervisor.ts';

interface FolderCheckLog {
  directoryIdentity?: BrainDirectoryComparison;
}

export type LocalBrainDeletionEvent = Readonly<Record<string, string | number | null>>;

export interface LocalBrainDeletionOptions {
  readonly stateRoot: string;
  readonly supervisor: Pick<BrainSupervisor, 'holdOff' | 'stopAndHold'>;
  readonly lookup: (
    brainId: string,
    signal: AbortSignal,
  ) => Promise<BrainCheckOutcome<LocalBrainLookup>>;
  readonly place: (folder: string, signal: AbortSignal) => Promise<BrainCheckOutcome<FolderPlace>>;
  readonly checkFolder: (
    brainId: string,
    signal: AbortSignal,
  ) => Promise<BrainCheckOutcome<FolderCheckAnswer>>;
  readonly holdChecksDuring: <T>(work: () => Promise<T>) => Promise<T>;
  readonly forgetSettings: (brainId: DeviceBrainId) => Promise<AppliedSettingsChange>;
  readonly listChanged: () => void;
  readonly logger: {
    info(fields: LocalBrainDeletionEvent, message: string): void;
    warn(fields: LocalBrainDeletionEvent, message: string): void;
  };
}

export type BrainFolderTrashAnswer =
  | { readonly kind: 'moved' }
  | {
      readonly kind: 'refused';
      readonly trash: TrashItemRefusalReason;
      readonly detail: string | null;
    }
  | { readonly kind: 'unavailable' };

export type BrainFolderTrash = (
  folder: string,
  identity: { readonly device: string; readonly inode: string; readonly birth: string | null },
) => Promise<BrainFolderTrashAnswer>;

export interface LocalBrainDeletion {
  delete(request: BrainDeleteRequest, trash: BrainFolderTrash | null): Promise<BrainDeletion>;
  deleteForApp(
    params: Record<string, unknown>,
    caller: Pick<ControlConnection, 'client' | 'ask'>,
  ): Promise<BrainDeletion>;
}

type FolderStep =
  | { readonly kind: 'done'; readonly folder: DeletedBrainFolder | 'kept' }
  | { readonly kind: 'refused'; readonly refusal: BrainDeleteRefusal };

export const TRASH_UNAVAILABLE: BrainDeleteRefusal = {
  reason: 'trash-unavailable',
  message:
    'OpenKnowledge cannot move folders to the Trash on this computer from here, so nothing was deleted. To delete the brain and keep its folder, delete it without moveFolderToTrash, then remove the folder yourself.',
};

function appFolderTrash(
  caller: Pick<ControlConnection, 'ask'>,
  requestId: string,
): BrainFolderTrash {
  return async (folder) => {
    const answered = TrashBrainFolderAnswerSchema.safeParse(
      await caller.ask(TRASH_BRAIN_FOLDER_ASK, { requestId, folder }),
    );
    if (!answered.success)
      throw new ControlError(
        'failed',
        'The app gave no answer about moving the brain’s folder to the Trash, so nothing was deleted.',
      );
    const trash = answered.data;
    return trash.ok
      ? { kind: 'moved' }
      : { kind: 'refused', trash: trash.reason, detail: trash.detail || null };
  };
}

async function keptFolder(path: string | null): Promise<DeletedBrainFolder> {
  if (path === null) return null;
  try {
    const stat = await lstat(path);
    return { path, outcome: stat.isDirectory() ? 'kept' : 'unconfirmed' };
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { path, outcome: missing ? 'already_gone' : 'unconfirmed' };
  }
}

const refusedWith = (refusal: BrainDeleteRefusal): BrainDeletion => ({ kind: 'refused', refusal });

const NOT_ON_THIS_COMPUTER: BrainDeleteRefusal = {
  reason: 'not-on-this-computer',
  message: 'No brain with this id is on this computer.',
};

const CLOUD_MOVE_INCOMPLETE: BrainDeleteRefusal = {
  reason: 'cloud-move-incomplete',
  message:
    'The move to Cloud did not finish. Reconnect the original folder and reopen OpenKnowledge to recover the move. Nothing was deleted.',
};

function conversionRefusal(conversion: BrainConversion) {
  return conversion.state === 'converted' ? NOT_ON_THIS_COMPUTER : CLOUD_MOVE_INCOMPLETE;
}

export function createLocalBrainDeletion(options: LocalBrainDeletionOptions): LocalBrainDeletion {
  const { logger } = options;
  const bound = () => AbortSignal.timeout(BRAIN_CHECK_BOUND_MS);

  const serverOf = async (
    brainId: DeviceBrainId,
  ): Promise<BrainServerTargetSpec | 'absent' | undefined> => {
    const found = await options.lookup(brainId, bound());
    if (found.kind !== 'answered') return undefined;
    const recorded = found.value;
    switch (recorded.kind) {
      case 'absent':
      case 'converted':
        return 'absent';
      case 'legacy-database-only':
      case 'unbound':
      case 'unreadable':
        return undefined;
      case 'imported': {
        const placed = await options.place(recorded.contentRoot, bound());
        if (
          placed.kind !== 'answered' ||
          placed.value.kind !== 'found' ||
          placed.value.brainId !== brainId
        )
          return undefined;
        return {
          kind: 'folder',
          brainRoot: placed.value.projectRoot,
          lockDir: placed.value.lockDir,
          alias: recorded.alias ?? aliasBase(placed.value.projectRoot),
          brainId,
        };
      }
    }
  };

  const folderNotConfirmed = (
    finding: Extract<BrainDeleteRefusal, { reason: 'folder-not-confirmed' }>['finding'],
    message: string,
  ): FolderStep => ({
    kind: 'refused',
    refusal: { reason: 'folder-not-confirmed', finding, message },
  });

  const changedFolder = (path: string) =>
    folderNotConfirmed('changed', `Something other than this brain’s folder is at ${path}.`);

  const prepareFolder = async (
    brainId: DeviceBrainId,
    trash: BrainFolderTrash | 'keep',
    log: FolderCheckLog,
  ): Promise<FolderStep> => {
    const checked = await options.checkFolder(brainId, bound());
    if (checked.kind !== 'answered')
      return folderNotConfirmed('unanswered', 'The check of the brain’s folder did not answer.');
    const folder = checked.value;
    if (
      folder.kind !== 'no-folder' &&
      folder.conversion &&
      isConversionOf(folder.conversion, brainId)
    )
      return { kind: 'refused', refusal: conversionRefusal(folder.conversion) };
    if (trash === 'keep') return { kind: 'done', folder: 'kept' };
    switch (folder.kind) {
      case 'missing':
        return { kind: 'done', folder: { path: folder.contentRoot, outcome: 'already_gone' } };
      case 'no-folder':
        return folderNotConfirmed('no-folder', 'This computer’s record names no folder to move.');
      case 'changed':
        return changedFolder(folder.contentRoot);
      case 'unreadable':
        return folderNotConfirmed(
          'unreadable',
          `${folder.contentRoot} could not be read: ${folder.detail}`,
        );
      case 'present':
        log.directoryIdentity = folder.directoryIdentity;
        if (folder.directoryIdentity === 'different') return changedFolder(folder.contentRoot);
        if (folder.directoryIdentity !== 'full-match')
          return folderNotConfirmed(
            'cannot-tell',
            `The folder at ${folder.contentRoot} could not be confirmed as this brain’s folder.`,
          );
        break;
    }
    const moved = await trash(folder.contentRoot, folder.identity);
    switch (moved.kind) {
      case 'moved':
        return { kind: 'done', folder: { path: folder.contentRoot, outcome: 'moved_to_trash' } };
      case 'unavailable':
        return { kind: 'refused', refusal: TRASH_UNAVAILABLE };
      case 'refused':
        return {
          kind: 'refused',
          refusal: {
            reason: 'trash-refused',
            trash: moved.trash,
            detail: moved.detail,
            message: moved.detail
              ? `Could not confirm moving ${folder.contentRoot} to the Trash (${moved.trash}): ${moved.detail}`
              : `${folder.contentRoot} was not moved to the Trash (${moved.trash}).`,
          },
        };
    }
  };

  const reportLeft = (brainId: DeviceBrainId, retained: readonly RetainedBrainState[]) => {
    for (const left of retained) {
      if (left.kind === 'preserved') continue;
      logger.warn(
        {
          event: 'local-brain.delete.left',
          brainId,
          piece: left.piece,
          reason: left.reason,
          path: left.path ?? null,
          ...('message' in left ? { detail: left.message } : {}),
        },
        'a deleted brain left something this computer kept for it',
      );
    }
  };

  const forgetSettings = async (brainId: DeviceBrainId) => {
    try {
      const forgotten = await options.forgetSettings(brainId);
      if (forgotten.kind === 'unreadable')
        logger.warn(
          {
            event: 'local-brain.delete.settings-left',
            brainId,
            outcome: 'unreadable',
            code: forgotten.code ?? null,
          },
          'a deleted brain’s settings on this computer were left: the settings file could not be read',
        );
    } catch (error) {
      logger.warn(
        {
          event: 'local-brain.delete.settings-left',
          brainId,
          outcome: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        },
        'a deleted brain’s settings on this computer could not be removed',
      );
    }
  };

  const remove = async (
    brainId: DeviceBrainId,
    moved: DeletedBrainFolder | 'kept',
  ): Promise<BrainDeletion> => {
    const removal = await options.holdChecksDuring(() =>
      removeLocalBrain({ projectId: brainId, stateRoot: options.stateRoot }),
    );
    switch (removal.kind) {
      case 'absent':
        reportLeft(brainId, removal.retained ?? []);
        return refusedWith(NOT_ON_THIS_COMPUTER);
      case 'failed': {
        options.listChanged();
        const detail =
          removal.error instanceof Error ? removal.error.message : String(removal.error);
        const folder = moved === 'kept' ? await keptFolder(removal.folder) : moved;
        const movedNotice =
          folder?.outcome === 'moved_to_trash' ? ` ${folder.path} was moved to the Trash.` : '';
        return refusedWith({
          reason: 'not-deleted',
          folder,
          message: `The brain was not deleted because its ${removal.piece} could not be removed (${detail}).${movedNotice}`,
        });
      }
      case 'removed':
        options.listChanged();
        reportLeft(brainId, removal.retained);
        await forgetSettings(brainId);
        return {
          kind: 'deleted',
          folder: moved === 'kept' ? await keptFolder(removal.folder) : moved,
        };
    }
  };

  const run = async (
    brainId: DeviceBrainId,
    trash: BrainFolderTrash | 'keep',
    holdOff: BrainHoldOff,
    log: FolderCheckLog,
  ): Promise<BrainDeletion> => {
    const server = await serverOf(brainId);
    if (server === 'absent') return refusedWith(NOT_ON_THIS_COMPUTER);
    if (server !== undefined) holdOff.includeFolder(server.lockDir);
    const { FolderLock } = await import('@inkeep/openknowledge-daemon');
    const lifecycle = FolderLock.holdBrainLifecycle({
      projectId: brainId,
      stateDir: options.stateRoot,
    });
    if ('heldBy' in lifecycle)
      return refusedWith({
        reason: 'busy',
        message: 'This brain is already being moved to the Cloud or deleted.',
      });
    try {
      const conversion = recordedBrainConversion(options.stateRoot, brainId);
      if (conversion === 'unreadable')
        return refusedWith({
          reason: 'cloud-move-status-unknown',
          message:
            'OpenKnowledge could not verify whether this brain moved to Cloud. Check the move in OpenKnowledge before deleting it. Nothing was deleted.',
        });
      if (conversion) return refusedWith(conversionRefusal(conversion));
      const hold = await options.supervisor.stopAndHold(brainId, server, () =>
        FolderLock.holdBrain({ projectId: brainId, stateDir: options.stateRoot }),
      );
      if (hold.kind === 'not-stopped')
        return refusedWith({ reason: 'not-stopped', cause: hold.cause, message: hold.message });
      try {
        const folder = await prepareFolder(brainId, trash, log);
        if (folder.kind === 'refused') return refusedWith(folder.refusal);
        return await remove(brainId, folder.folder);
      } finally {
        hold.release();
      }
    } finally {
      lifecycle.release();
    }
  };

  const deleteBrain = async (
    { brainId, moveFolderToTrash }: BrainDeleteRequest,
    trash: BrainFolderTrash | null,
  ): Promise<BrainDeletion> => {
    if (moveFolderToTrash && trash === null) return refusedWith(TRASH_UNAVAILABLE);
    const holdOff = options.supervisor.holdOff(brainId);
    if (holdOff === undefined)
      return refusedWith({
        reason: 'busy',
        message: 'A delete of this brain is already running.',
      });
    const log: FolderCheckLog = {};
    let answer: BrainDeletion | undefined;
    try {
      answer = await run(
        brainId,
        moveFolderToTrash && trash !== null ? trash : 'keep',
        holdOff,
        log,
      );
      return answer;
    } finally {
      holdOff.release();
      logger.info(
        {
          event: 'local-brain.delete',
          brainId,
          moveFolderToTrash: String(moveFolderToTrash),
          ...log,
          result: answer === undefined ? 'error' : answer.kind,
          ...(answer?.kind === 'refused' ? { reason: answer.refusal.reason } : {}),
          ...(answer?.kind === 'deleted' ? { outcome: answer.folder?.outcome ?? null } : {}),
          ...(answer?.kind === 'refused' ? { detail: answer.refusal.message } : {}),
        },
        `a delete of a brain on this computer ended: ${answer === undefined ? 'error' : answer.kind}`,
      );
    }
  };

  return {
    delete: deleteBrain,
    async deleteForApp(params, caller) {
      if (caller.client !== 'app')
        throw new ControlError(
          'unsupported',
          'Only the app sends this request; agents delete a brain with the brains tool.',
        );
      const parsed = DeleteLocalBrainRequestSchema.safeParse(params);
      if (!parsed.success)
        throw new ControlError(
          'bad-request',
          'delete-local-brain needs brainId, moveFolderToTrash and requestId.',
        );
      const { requestId, ...request } = parsed.data;
      return deleteBrain(request, appFolderTrash(caller, requestId));
    },
  };
}
