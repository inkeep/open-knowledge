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
  BRAIN_DELETE_FOLDER_OUTCOMES,
  BrainDeleteRefusal,
  BrainDeletion,
} from '@inkeep/openknowledge-core/shell-bridge';
import {
  aliasBase,
  type BrainDirectoryComparison,
  type LocalBrainLookup,
  type RetainedBrainState,
  removeLocalBrain,
} from '@inkeep/openknowledge-local-brain';
import { BRAIN_CHECK_BOUND_MS, type BrainCheckOutcome } from '../../brain-checks/ask.ts';
import type { FolderCheckAnswer, FolderPlace } from '../../brain-checks/questions.ts';
import type { BrainHoldOff, BrainServerTargetSpec, BrainSupervisor } from './supervisor.ts';

type FolderOutcome = (typeof BRAIN_DELETE_FOLDER_OUTCOMES)[number];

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
  readonly forgetSettings: ((brainId: DeviceBrainId) => Promise<AppliedSettingsChange>) | null;
  readonly listChanged: () => void;
  readonly logger: {
    info(fields: LocalBrainDeletionEvent, message: string): void;
    warn(fields: LocalBrainDeletionEvent, message: string): void;
  };
}

export interface LocalBrainDeletion {
  delete(
    params: Record<string, unknown>,
    caller: Pick<ControlConnection, 'client' | 'ask'>,
  ): Promise<BrainDeletion>;
}

type FolderStep =
  | { readonly kind: 'done'; readonly folder: FolderOutcome }
  | { readonly kind: 'refused'; readonly refusal: BrainDeleteRefusal };

const refusedWith = (refusal: BrainDeleteRefusal): BrainDeletion => ({ kind: 'refused', refusal });

const NOT_ON_THIS_COMPUTER: BrainDeleteRefusal = {
  reason: 'not-on-this-computer',
  message: 'No brain with this id is on this computer.',
};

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

  const moveToTrash = async (
    brainId: DeviceBrainId,
    requestId: string,
    caller: Pick<ControlConnection, 'ask'>,
    log: FolderCheckLog,
  ): Promise<FolderStep> => {
    const checked = await options.checkFolder(brainId, bound());
    if (checked.kind !== 'answered')
      return folderNotConfirmed('unanswered', 'The check of the brain’s folder did not answer.');
    const folder = checked.value;
    switch (folder.kind) {
      case 'missing':
        return { kind: 'done', folder: 'missing' };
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
    const answered = TrashBrainFolderAnswerSchema.safeParse(
      await caller.ask(TRASH_BRAIN_FOLDER_ASK, { requestId, folder: folder.contentRoot }),
    );
    if (!answered.success)
      throw new ControlError(
        'failed',
        'The app gave no answer about moving the brain’s folder to the Trash, so nothing was deleted.',
      );
    const trash = answered.data;
    if (trash.ok) return { kind: 'done', folder: 'moved' };
    return {
      kind: 'refused',
      refusal: {
        reason: 'trash-refused',
        trash: trash.reason,
        detail: trash.detail || null,
        message: trash.detail
          ? `${folder.contentRoot} was not moved to the Trash (${trash.reason}): ${trash.detail}`
          : `${folder.contentRoot} was not moved to the Trash (${trash.reason}).`,
      },
    };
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
    if (options.forgetSettings === null) {
      logger.warn(
        { event: 'local-brain.delete.settings-left', brainId, outcome: 'no-settings-store' },
        'a deleted brain’s settings on this computer were left: no settings file is kept here',
      );
      return;
    }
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

  const remove = async (brainId: DeviceBrainId, folder: FolderOutcome): Promise<BrainDeletion> => {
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
        return refusedWith({
          reason: 'not-deleted',
          folder,
          message: `The brain was not deleted: its ${removal.piece} could not be removed (${detail}).`,
        });
      }
      case 'removed':
        options.listChanged();
        reportLeft(brainId, removal.retained);
        await forgetSettings(brainId);
        return { kind: 'deleted', folder };
    }
  };

  const run = async (
    brainId: DeviceBrainId,
    choice: 'trash' | 'leave',
    requestId: string,
    caller: Pick<ControlConnection, 'ask'>,
    holdOff: BrainHoldOff,
    log: FolderCheckLog,
  ): Promise<BrainDeletion> => {
    const server = await serverOf(brainId);
    if (server === 'absent') return refusedWith(NOT_ON_THIS_COMPUTER);
    if (server !== undefined) holdOff.includeFolder(server.lockDir);
    const { FolderLock } = await import('@inkeep/openknowledge-daemon');
    const hold = await options.supervisor.stopAndHold(brainId, server, () =>
      FolderLock.holdBrain({ projectId: brainId, stateDir: options.stateRoot }),
    );
    if (hold.kind === 'not-stopped')
      return refusedWith({ reason: 'not-stopped', cause: hold.cause, message: hold.message });
    try {
      const folder: FolderStep =
        choice === 'leave'
          ? { kind: 'done', folder: 'left' }
          : await moveToTrash(brainId, requestId, caller, log);
      if (folder.kind === 'refused') return refusedWith(folder.refusal);
      return await remove(brainId, folder.folder);
    } finally {
      hold.release();
    }
  };

  return {
    async delete(params, caller) {
      if (caller.client !== 'app')
        throw new ControlError('unsupported', 'Only the app deletes a brain on this computer.');
      const parsed = DeleteLocalBrainRequestSchema.safeParse(params);
      if (!parsed.success)
        throw new ControlError(
          'bad-request',
          'delete-local-brain needs brainId, folder (trash or leave) and requestId.',
        );
      const { brainId, folder, requestId } = parsed.data;
      const holdOff = options.supervisor.holdOff(brainId);
      if (holdOff === undefined)
        return refusedWith({
          reason: 'busy',
          message: 'A delete of this brain is already running.',
        });
      const log: FolderCheckLog = {};
      let answer: BrainDeletion | undefined;
      try {
        answer = await run(brainId, folder, requestId, caller, holdOff, log);
        return answer;
      } finally {
        holdOff.release();
        logger.info(
          {
            event: 'local-brain.delete',
            brainId,
            folder,
            ...log,
            result: answer === undefined ? 'error' : answer.kind,
            ...(answer?.kind === 'refused' ? { reason: answer.refusal.reason } : {}),
            ...(answer?.kind === 'deleted' ? { outcome: answer.folder } : {}),
            ...(answer?.kind === 'refused' ? { detail: answer.refusal.message } : {}),
          },
          `a delete of a brain on this computer ended: ${answer === undefined ? 'error' : answer.kind}`,
        );
      }
    },
  };
}
