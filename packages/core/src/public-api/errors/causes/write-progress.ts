import * as z from 'zod';
import { RenameRewrittenDocSchema } from '../../../schemas/api/asset-links.ts';
import { SKILL_MOVE_FIELDS } from './skill-move-fields.ts';

export const RenamedPathSchema = z
  .strictObject({
    fromPath: z.string().min(1).meta({ description: 'Brain-relative path before the rename.' }),
    toPath: z.string().min(1).meta({ description: 'Brain-relative path after the rename.' }),
  })
  .meta({
    id: 'RenamedPath',
    description: 'The old and new paths of an item renamed before the operation stopped.',
  });

export const CommittedSchema = z.boolean().meta({
  description:
    'If `true`, the server applied some or all of the changes before the error. Check which steps succeeded. Do not repeat the request. If `false`, no changes were applied.',
});

export const AssetPathSchema = z.string().meta({ description: 'The asset that was being moved.' });

export const StrandedDocsSchema = z.array(z.string()).meta({
  description:
    'Documents whose links now point to the asset’s intended destination even though the move failed.',
});

export const RenamedPathsSchema = z.array(RenamedPathSchema).meta({
  description: 'Paths renamed before the failure. They keep the new name.',
});

export const KeptPathsSchema = z
  .array(z.string())
  .meta({ description: 'Paths that kept their old name.' });

export const TrashEntryReferencesSchema = z
  .array(
    z
      .strictObject({
        trashEntryId: z.string().min(1).meta({ description: 'ID of the trash entry.' }),
      })
      .meta({
        id: 'TrashEntryReference',
        description: 'A trash entry holding something the operation moved to the trash.',
      }),
  )
  .meta({
    description:
      'Trash entries holding what the operation moved to the trash before it stopped. Pass each `trashEntryId` to `brains_trash_restore` to recover it.',
  });

export const ChangedBeforeFailureSchema = z
  .array(
    RenameRewrittenDocSchema.meta({
      id: 'ChangedBeforeFailureDocument',
      description: 'A document changed before the operation stopped.',
    }),
  )
  .meta({
    description:
      'Documents changed before the failure. They keep the change, and a retry skips them as already done.',
  });

export const FailedDocSchema = z
  .string()
  .meta({ description: 'The document the operation stopped at and could not change.' });

export const STRANDED_ASSET_FIELDS = {
  assetPath: AssetPathSchema.optional(),
  strandedDocs: StrandedDocsSchema.optional(),
} as const;

const WRITE_PROGRESS_FIELDS = {
  committed: CommittedSchema.optional(),
  renamedPaths: RenamedPathsSchema.optional(),
  kept: KeptPathsSchema.optional(),
  assetPath: AssetPathSchema.optional(),
  strandedDocs: StrandedDocsSchema.optional(),
  trashEntries: TrashEntryReferencesSchema.optional(),
  rewrittenDocs: ChangedBeforeFailureSchema.optional(),
  removedDocs: ChangedBeforeFailureSchema.optional(),
  failedDoc: FailedDocSchema.optional(),
  ...SKILL_MOVE_FIELDS,
} as const;

type WriteProgressField = keyof typeof WRITE_PROGRESS_FIELDS;

export function writeProgressFields<const Field extends WriteProgressField>(
  ...fields: readonly Field[]
): Pick<typeof WRITE_PROGRESS_FIELDS, Field> {
  return Object.fromEntries(fields.map((field) => [field, WRITE_PROGRESS_FIELDS[field]])) as Pick<
    typeof WRITE_PROGRESS_FIELDS,
    Field
  >;
}

export const AffectedFileSchema = z.string().meta({
  description: 'Path of the affected file relative to the brain.',
});
