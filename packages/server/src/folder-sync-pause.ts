import { folderSyncRefusalMessage } from '@inkeep/openknowledge-core';
import type { FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { BrainOperationError } from './brain-operation-error.ts';

export interface FolderSyncHold {
  readonly pause: FolderSyncPause;
  readonly description: string;
  readonly clearsByItself?: boolean;
}

export interface FolderBranchCheck {
  now(): FolderSyncHold | undefined;
  heldNow(): FolderSyncHold | undefined;
  settled(): Promise<FolderSyncHold | undefined>;
}

export class FolderSyncPausedError extends BrainOperationError {
  readonly pause: FolderSyncPause;
  readonly description: string;

  constructor(action: string, hold: FolderSyncHold) {
    const { pause, description } = hold;
    const message = folderSyncRefusalMessage(action, pause, description);
    super({
      status: 409,
      type: 'urn:openknowledge:error:sync-not-active',
      title: 'Folder sync is paused.',
      options: {
        detail: message,
        extensions: {
          committed: false,
          ...(pause.lockedBranch === null ? {} : { lockedBranch: pause.lockedBranch }),
          ...(pause.checkedOutBranch === null ? {} : { checkedOutBranch: pause.checkedOutBranch }),
        },
      },
    });
    this.name = 'FolderSyncPausedError';
    this.message = message;
    this.pause = pause;
    this.description = description;
  }
}

export function assertFolderWritableNow(check: FolderBranchCheck, action: string): void {
  const hold = check.heldNow();
  if (hold !== undefined) throw new FolderSyncPausedError(action, hold);
}

export async function assertFolderWritable(
  check: FolderBranchCheck,
  action: string,
): Promise<void> {
  const hold = await check.settled();
  if (hold !== undefined) throw new FolderSyncPausedError(action, hold);
}
