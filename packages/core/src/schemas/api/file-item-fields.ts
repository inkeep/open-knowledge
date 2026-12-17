import * as z from 'zod';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { timestampSchema } from '../../public-api/timestamps.ts';
import { RESOURCE_ID_PREFIXES, ResourceIdSchemas } from '../../resource-ids.ts';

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

export function parentBrainId(noun: string) {
  return ResourceIdSchemas.brain.meta({
    description: `ID of the brain containing the ${noun}. Always returns the ID, even if you used an alias. ${idFormsDescription('brain')}`,
  });
}

export function fileItemFields<const Id extends z.ZodType>(
  id: Id,
  descriptions: {
    readonly noun: 'document' | 'asset' | 'folder' | 'link';
    readonly updatedAt: string;
  },
) {
  return {
    id: id.meta({
      description: `Opaque ID of the listed entry. New document IDs start with \`${RESOURCE_ID_PREFIXES.document}\`, assets with \`${RESOURCE_ID_PREFIXES.asset}\`, folders with \`${RESOURCE_ID_PREFIXES.folder}\` and symbolic links with \`${RESOURCE_ID_PREFIXES.symlink}\`.`,
    }),
    brainId: parentBrainId(descriptions.noun),
    path: filePathSchema(
      'Full path relative to the brain root, including the extension for files and without a trailing slash for folders. Examples include `guides/setup.md` and `images/logo.png`.',
    ),
    createdAt: timestampSchema(
      'When the brain first recorded the entry. For an incomplete upload, this is the start of the latest attempt.',
    ),
    updatedAt: timestampSchema(descriptions.updatedAt),
  };
}
