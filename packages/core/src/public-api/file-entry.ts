import * as z from 'zod';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { idFormsDescription, STABLE_DOCUMENT_ID_DESCRIPTION } from './resource-id-descriptions.ts';

export const StableDocumentIdSchema = ResourceIdSchemas.document.meta({
  description: STABLE_DOCUMENT_ID_DESCRIPTION,
});

export const FileEntryLocatorSchema = z.strictObject({
  projectId: ResourceIdSchemas.brain.meta({
    description: `Brain containing the document. ${idFormsDescription('brain')}`,
  }),
  documentId: StableDocumentIdSchema,
  documentPath: z.string().min(1).max(4096).meta({
    description: 'Current path relative to the brain root, including the file extension.',
  }),
});

export const FileEntryMetadataSchema = FileEntryLocatorSchema.extend({
  docExt: z.enum(['.md', '.mdx', '']).meta({
    description:
      'Markdown document extension (`.md` or `.mdx`). Empty for text documents because the filename includes the extension.',
  }),
});
