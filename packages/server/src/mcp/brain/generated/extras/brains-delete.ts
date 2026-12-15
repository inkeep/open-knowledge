import {
  LocalBrainDeletedSchema,
  LocalBrainDeleteQuerySchema,
} from '@inkeep/openknowledge-core/local-api';
import { warningsField } from '@inkeep/openknowledge-core/public-api';
import {
  BrainLifecycleSchema,
  WorkspaceIdSchema,
} from '@inkeep/openknowledge-core/public-api/schemas';
import { z } from 'zod';
import type { RunHandWrittenOp } from './types.ts';

export const BRAINS_DELETE = 'brains_delete';

const hostedDelete = z
  .strictObject({
    kind: z.literal('delete'),
    expectedWorkspaceId: WorkspaceIdSchema.optional().meta({
      description:
        'Cloud only. Pass the workspace ID you reviewed to prevent deletion after a transfer. Keep it unchanged on retry.',
    }),
  })
  .meta({
    description:
      'Delete a Cloud brain only when the user asks. Name the brain explicitly and pass its expectedWorkspaceId. Cloud retains its data. This connection cannot manage folders on a computer',
  });

export const brainsDeleteBranch = hostedDelete
  .extend({
    moveFolderToTrash: z
      .boolean()
      .optional()
      .meta({
        ...LocalBrainDeleteQuerySchema.shape.moveFolderToTrash.meta(),
        default: false,
      }),
  })
  .meta({
    description:
      'Delete a brain only when the user asks. Name the brain explicitly. Local deletion is permanent. For Cloud, pass expectedWorkspaceId. Folder sync here stops before Cloud deletion. Set moveFolderToTrash to move the folder before local deletion or after Cloud deletion',
  });

export type BrainsDeleteOp = z.infer<typeof brainsDeleteBranch>;

export const brainsDeleteOutput = BrainLifecycleSchema.extend({
  folder: LocalBrainDeletedSchema.shape.folder,
  warnings: warningsField,
});

export type BrainsDeleteAnswer = z.infer<typeof brainsDeleteOutput>;

export const brainsDelete: RunHandWrittenOp = {
  op: 'delete',
  standsFor: BRAINS_DELETE,
  branch: brainsDeleteBranch,
  cloudBranch: hostedDelete,
  output: brainsDeleteOutput,
  bind: (runners) => runners.delete,
};
