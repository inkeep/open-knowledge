import * as z from 'zod';
import { FolderSyncIncarnationIdSchema, ResourceIdSchemas } from '../resource-ids.ts';
import { idFormsDescription } from './resource-id-descriptions.ts';

export const FOLDER_SYNC_LIMITS = {
  operationsPerBatch: 1000,
  dependenciesPerOperation: 256,
  guardsPerOperation: 64,
  foldersPerOperation: 64,
  clientIdLength: 128,
  pathLength: 4096,
  versionLength: 1024,
  snapshotSubjects: 1000,
  snapshotRenames: 64,
  snapshotPageBytes: 4 * 1024 * 1024,
  stagedOperationsPerBatch: 20_000,
  stagedManifestBytes: 16 * 1024 * 1024,
  manifestProblems: 100,
} as const;

export const FolderSyncClientIdSchema = z
  .string()
  .min(1)
  .max(FOLDER_SYNC_LIMITS.clientIdLength)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
  .meta({
    description: 'Client-generated identifier for folder sync tracking.',
  });

export const ISSUED_ID_DESCRIPTION = 'Server-issued ID.';
export const FolderSyncBindingIdSchema = ResourceIdSchemas.folderSyncBinding.meta({
  description: `${ISSUED_ID_DESCRIPTION} ${idFormsDescription('folderSyncBinding')}`,
});
export const FolderSyncBatchIdSchema = ResourceIdSchemas.folderSyncBatch.meta({
  description: `${ISSUED_ID_DESCRIPTION} ${idFormsDescription('folderSyncBatch')}`,
});
export const FolderSyncServerIncarnationIdSchema = FolderSyncIncarnationIdSchema.meta({
  description: 'Server-issued binding version ID; changes whenever the binding is replaced.',
});

export const FolderSyncUploadAssociationSchema = z
  .strictObject({
    bindingId: FolderSyncBindingIdSchema,
    incarnationId: FolderSyncServerIncarnationIdSchema,
    batchId: FolderSyncBatchIdSchema,
    operationId: FolderSyncClientIdSchema,
  })
  .meta({
    id: 'FolderSyncUploadAssociation',
    description:
      'OpenKnowledge Desktop uses these IDs to match an upload to a change in a synced folder. The upload reserves no name and creates no folder.',
  });

export type FolderSyncUploadAssociation = z.output<typeof FolderSyncUploadAssociationSchema>;
