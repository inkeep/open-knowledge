import {
  ContentTrashPutError,
  ContentTrashStillMovingError,
  ContentTrashUnsettledError,
} from '@inkeep/openknowledge-server';
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import type { LocalAssetLane } from './asset-lane.ts';
import type { LocalFileSync } from './file-sync.ts';
import { movingItemsUnder, recordedContentUnder } from './folder-projector.ts';

export interface FolderDeleteHoldOptions {
  readonly db: ProjectDb;
  readonly projectId: string;
  readonly bindingId: string;
  readonly files: Pick<LocalFileSync, 'unsettledReason'>;
  readonly assets: Pick<LocalAssetLane, 'hold'>;
}

async function refuseMovingOut(options: FolderDeleteHoldOptions, path: string): Promise<void> {
  const { db, projectId: brainId, bindingId } = options;
  const recorded = await db.transaction((tx) => recordedContentUnder(tx, brainId, bindingId, path));
  const moving = recorded.filter(
    ({ ownerAt }) => ownerAt === null || (ownerAt !== path && !ownerAt.startsWith(`${path}/`)),
  );
  if (moving.length > 0) throw new ContentTrashStillMovingError(movingItemsUnder(path, moving));
}

export function folderDeleteHold(
  options: FolderDeleteHoldOptions,
): (path: string) => Promise<() => void> {
  return async (path) => {
    try {
      await refuseMovingOut(options, path);
      const unsettled = await options.files.unsettledReason();
      if (unsettled !== undefined) throw new ContentTrashUnsettledError(unsettled);
    } catch (error) {
      throw new ContentTrashPutError(error);
    }
    return options.assets.hold(path);
  };
}
