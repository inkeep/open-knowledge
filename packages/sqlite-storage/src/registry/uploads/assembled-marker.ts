import { z } from 'zod';

export type UploadAssembledResult = 'folder-sync-assembled' | 'leave-result';

const FolderSyncAssembledSchema = z.strictObject({ folderSync: z.literal('assembled') });

export function assembledResultText(result: UploadAssembledResult): string | null {
  switch (result) {
    case 'folder-sync-assembled':
      return JSON.stringify({ folderSync: 'assembled' } satisfies z.infer<
        typeof FolderSyncAssembledSchema
      >);
    case 'leave-result':
      return null;
    default:
      return result satisfies never;
  }
}

export function isFolderSyncAssembled(result: string | null): boolean {
  if (result === null) return false;
  let value: unknown;
  try {
    value = JSON.parse(result);
  } catch {
    return false;
  }
  return FolderSyncAssembledSchema.safeParse(value).success;
}
