import { isAbsolute } from 'node:path';
import { z } from 'zod';

export const CloudFolderSyncBindingSchema = z.object({
  projectUrl: z.string(),
  folder: z.string(),
  projectDir: z.string().refine(isAbsolute).optional(),
  principalId: z.string().nullable(),
  undrained: z.literal(true).optional(),
});

export type CloudFolderSyncBinding = z.infer<typeof CloudFolderSyncBindingSchema>;

export const FOLDER_BINDING_BRAIN_KEYS = {
  projectUrl: 'brainUrl',
  projectDir: 'brainDir',
} as const;
