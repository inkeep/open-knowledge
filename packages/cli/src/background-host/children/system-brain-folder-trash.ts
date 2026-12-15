import { lstatSync, realpathSync } from 'node:fs';
import { type OsTrash, PLATFORM_OS_TRASH, systemOsTrash } from '@inkeep/openknowledge-local-brain';
import {
  extractTrashDetail,
  type FolderLocationProbes,
  refuseUnsafeTrashLocation,
} from '@inkeep/openknowledge-server';
import type { BrainFolderTrash } from './local-brain-deletion.ts';

export interface SystemBrainFolderTrashOptions {
  readonly platform?: NodeJS.Platform;
  readonly osTrash?: OsTrash;
  readonly location?: Omit<FolderLocationProbes, 'platform'>;
}

export function systemBrainFolderTrash({
  platform = process.platform,
  osTrash = systemOsTrash,
  location,
}: SystemBrainFolderTrashOptions = {}): BrainFolderTrash | null {
  if (PLATFORM_OS_TRASH[platform] === undefined) return null;
  const refuse = refuseUnsafeTrashLocation(
    { ...location, platform },
    'Delete the brain and keep its folder instead',
  );
  return async (folder, identity) => {
    const refusal = refuse(folder);
    if (refusal !== null)
      return { kind: 'refused', trash: refusal.reason, detail: refusal.detail ?? null };
    try {
      const stat = lstatSync(folder, { bigint: true });
      if (
        !stat.isDirectory() ||
        String(stat.dev) !== identity.device ||
        String(stat.ino) !== identity.inode ||
        (identity.birth !== null && String(stat.birthtimeNs) !== identity.birth) ||
        realpathSync.native(folder) !== folder
      )
        return {
          kind: 'refused',
          trash: 'system-error',
          detail: 'The folder changed after OpenKnowledge checked it.',
        };
    } catch (error) {
      return { kind: 'refused', trash: 'not-found', detail: extractTrashDetail(error) ?? null };
    }
    const moved = await osTrash(folder);
    switch (moved.kind) {
      case 'moved':
        return { kind: 'moved' };
      case 'unavailable':
        return { kind: 'unavailable' };
      case 'timed-out':
        return {
          kind: 'refused',
          trash: 'system-error',
          detail: 'The Trash helper timed out. Check the folder and Trash to see whether it moved.',
        };
      case 'failed':
        return {
          kind: 'refused',
          trash: 'system-error',
          detail: extractTrashDetail(moved.error) ?? null,
        };
    }
  };
}
