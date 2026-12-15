import {
  type BrainRef,
  brainKey,
  type DeviceBrainId,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import {
  type BrainDeleteAnswer,
  type BrainDeleteRequest,
  BrainDeletionSchema,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { DesktopLogger } from '../desktop-logger.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import type { DeviceBrainIdentity } from './brain-opener.ts';

export interface BrainDeletionDeps {
  readonly shownBrain: (window: ShellWindowId) => BrainRef | null;
  readonly movingToCloud: (brainId: DeviceBrainId) => boolean;
  readonly send: (request: BrainDeleteRequest) => Promise<unknown>;
  readonly forgetBrain: (brain: DeviceBrainIdentity) => void;
  readonly logger: Pick<DesktopLogger, 'info' | 'warn'>;
}

export type BrainDeletion = (
  window: ShellWindowId,
  request: BrainDeleteRequest,
) => Promise<BrainDeleteAnswer>;

class NotThisWindowsBrainError extends Error {
  constructor() {
    super('A window deletes only the brain it shows.');
    this.name = 'NotThisWindowsBrainError';
  }
}

export function createBrainDeletion(deps: BrainDeletionDeps): BrainDeletion {
  return async (window, request) => {
    const brain: DeviceBrainIdentity = { host: 'device', brainId: request.brainId };
    const shown = deps.shownBrain(window);
    if (shown === null || brainKey(identityOf(shown)) !== brainKey(brain))
      throw new NotThisWindowsBrainError();
    if (deps.movingToCloud(request.brainId))
      return {
        kind: 'refused',
        refusal: { reason: 'busy', message: 'A move of this brain to the Cloud is under way.' },
      };
    let reply: unknown;
    try {
      reply = await deps.send(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.warn(
        { event: 'brain-deletion.unanswered', brainId: request.brainId, err: error },
        'a delete of a brain on this computer got no answer',
      );
      return { kind: 'error', message };
    }
    const answered = BrainDeletionSchema.safeParse(reply);
    if (!answered.success) {
      deps.logger.warn(
        { event: 'brain-deletion.unreadable', brainId: request.brainId },
        'a delete of a brain on this computer got an answer this app cannot read',
      );
      return { kind: 'error', message: 'The answer to the delete could not be read.' };
    }
    const deletion = answered.data;
    if (deletion.kind === 'deleted') deps.forgetBrain(brain);
    deps.logger.info(
      {
        event: 'brain-deletion.answered',
        brainId: request.brainId,
        moveFolderToTrash: request.moveFolderToTrash,
        result: deletion.kind,
        ...(deletion.kind === 'refused' ? { reason: deletion.refusal.reason } : {}),
      },
      `a delete of a brain on this computer was answered: ${deletion.kind}`,
    );
    return deletion;
  };
}
