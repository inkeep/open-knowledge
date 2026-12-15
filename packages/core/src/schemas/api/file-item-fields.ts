import * as z from 'zod';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { timestampSchema } from '../../public-api/timestamps.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';

export const FILE_KINDS = ['document', 'asset', 'folder', 'symlink'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const FolderIdSchema = ResourceIdSchemas.folder.meta({
  description: `Folder ID. Stays the same after a move or rename. ${idFormsDescription('folder')}`,
});

export const AssetIdSchema = ResourceIdSchemas.asset.meta({
  description: `Asset ID. Stays the same when the upload finishes or the file is moved or renamed. ${idFormsDescription('asset')}`,
});

export const SymlinkIdSchema = ResourceIdSchemas.symlink.meta({
  description: `ID of the symbolic link itself. ${idFormsDescription('symlink')}`,
});

export function filePathSchema(description: string) {
  return z.string().min(1).meta({ description });
}

const CREATED_AT_DESCRIPTION =
  'When the entry was created. Moving or renaming it preserves this timestamp.';

export function parentBrainId(noun: string) {
  return ResourceIdSchemas.brain.meta({
    description: `ID of the brain containing the ${noun}. Always returns the ID, even if you used an alias. ${idFormsDescription('brain')}`,
  });
}

export function fileItemFields<const Id extends z.ZodType>(
  id: Id,
  descriptions: {
    readonly noun: 'document' | 'asset' | 'folder' | 'link';
    readonly path: string;
    readonly createdAt?: string;
    readonly updatedAt: string;
  },
) {
  return {
    id,
    brainId: parentBrainId(descriptions.noun),
    path: filePathSchema(descriptions.path),
    createdAt: timestampSchema(descriptions.createdAt ?? CREATED_AT_DESCRIPTION),
    updatedAt: timestampSchema(descriptions.updatedAt),
  };
}
