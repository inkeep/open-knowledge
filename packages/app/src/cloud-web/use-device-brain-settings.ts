import { useContentTrashRetentionDays, useDeleteUndo } from '@/lib/content-trash';
import { useFolderSync } from '@/lib/folder-sync-store';
import { folderSyncFollowsGit } from '@/lib/folder-sync-switch';
import type { DeviceBrainSettings } from './settings-sections';

export function useDeviceBrainSettings(): DeviceBrainSettings {
  const trashRetentionDays = useContentTrashRetentionDays();
  const deleteUndo = useDeleteUndo();
  const syncsWithGit = folderSyncFollowsGit(useFolderSync());
  return {
    host: 'device',
    keepsTrash: trashRetentionDays !== undefined || deleteUndo,
    syncsWithGit,
  };
}
