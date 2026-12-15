import { posix } from 'node:path';
import {
  SKILL_SERVE_MAX_FILES,
  SkillCompanionBytesSchema,
  SkillImportRequestSchema,
} from '@inkeep/openknowledge-core';
import { z } from 'zod';

export const SkillInlineImportRequestSchema = SkillImportRequestSchema.extend({
  companions: z.array(SkillCompanionBytesSchema).max(SKILL_SERVE_MAX_FILES).optional(),
  replace: z.boolean().optional().meta({
    description:
      'Replace a skill of the same name: files only the old version had are removed and the new bundle is written in one commit.',
  }),
  files: z
    .array(z.object({ path: z.string().min(1), text: z.string() }).strict())
    .min(1)
    .max(SKILL_SERVE_MAX_FILES)
    .refine(
      (files) => new Set(files.map((file) => posix.normalize(file.path))).size === files.length,
      {
        error: 'Inline skill bundle paths must be unique.',
      },
    )
    .optional()
    .meta({
      description:
        'Import this text bundle instead of fetching `source`, which then only labels the provenance. Requires `skill` as the name and a `SKILL.md` entry.',
    }),
}).superRefine((input, context) => {
  if (input.companions !== undefined && input.files === undefined)
    context.addIssue({
      code: 'custom',
      message: 'Companions require an inline files bundle.',
      path: ['companions'],
    });
});
export type SkillInlineImportRequest = z.infer<typeof SkillInlineImportRequestSchema>;

export const BrainSkillImportRequestSchema = SkillInlineImportRequestSchema.safeExtend({
  path: z.string().min(1).max(4096).optional().meta({
    description:
      'Brain folder to import into, such as `.claude/skills`; the skill lands in `<path>/<name>`, or becomes a link there to an identical skill of that name in another skills folder.',
  }),
});
export type BrainSkillImportRequest = z.infer<typeof BrainSkillImportRequestSchema>;
