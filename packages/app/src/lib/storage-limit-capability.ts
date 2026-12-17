import { importsAsPage } from '@/editor/image-upload/cloud-markdown-import';
import {
  type StorageLimitedAction,
  type StorageRefusedLimit,
  showWorkspaceStorageRefusal,
  storageLimitRefusing,
} from './workspace-storage-refusal';

export function uploadActionOf(file: File): StorageLimitedAction {
  return importsAsPage(file) ? 'createDocuments' : 'upload';
}

export function storageLimitRefusingAny(
  actions: readonly StorageLimitedAction[],
): StorageRefusedLimit | null {
  for (const action of actions) {
    const limit = storageLimitRefusing(action);
    if (limit !== null) return limit;
  }
  return null;
}

export function refuseOverStorageLimit(actions: readonly StorageLimitedAction[]): boolean {
  const limit = storageLimitRefusingAny(actions);
  if (limit === null) return false;
  showWorkspaceStorageRefusal(limit);
  return true;
}
