import * as z from 'zod';
import { defineCause } from './define.ts';

const DEVICE_SKILL_MOVE_REFUSALS = [
  'signed_out',
  'brain_unreachable',
  'files_unavailable',
  'copy_mismatch',
  'source_not_removed',
] as const;

export const SKILLS_CAUSES = {
  EXCLUDED_FROM_BRAIN: defineCause('EXCLUDED_FROM_BRAIN', {
    status: 400,
    retryable: false,
    summary:
      "The skill is inside the brain, but the brain's ignore rules leave its `SKILL.md` out, so it can only be previewed. Remove it from `.gitignore` to edit it.",
    legacyReason: null,
  }),
  NOT_FORKED: defineCause('NOT_FORKED', {
    status: 409,
    retryable: false,
    summary:
      'The skill has no copy that differs from the one in `.agents/skills`, so there is no fork to resolve.',
    legacyReason: 'not_forked',
  }),
  SKILL_FOLDER_LINKED: defineCause('SKILL_FOLDER_LINKED', {
    status: 409,
    retryable: false,
    summary:
      'The skills folder, or a folder above it, is a link, so the skill was not changed. Remove the link at `link`, then make the change.',
    data: {
      link: z.string().min(1).meta({
        description:
          'Path of the link: relative to the brain for a brain skill, or starting with `~/` for a Global skill.',
      }),
      target: z.string().meta({ description: 'Where the link points.' }),
    },
    legacyReason: null,
  }),
  SKILL_FORKED: defineCause('SKILL_FORKED', {
    status: 409,
    retryable: false,
    summary:
      'The skill has more than one copy, so nothing was changed. Where the operation takes `folderId`, name one from `copies`; otherwise keep one with `brains_skills_resolveFork`.',
    data: {
      copies: z
        .array(
          z.strictObject({
            path: z.string().min(1).meta({ description: "Path of the copy's `SKILL.md`." }),
            folderId: z.string().min(1).meta({ description: 'ID of the copy’s folder.' }),
          }),
        )
        .optional()
        .meta({ description: 'Each copy of the skill, for choosing one by `folderId`.' }),
    },
    legacyReason: null,
  }),
  DEVICE_SKILL_MOVE_REFUSED: defineCause('DEVICE_SKILL_MOVE_REFUSED', {
    status: 409,
    retryable: false,
    summary:
      'Moving the skill between a brain and Global did not finish. Check `copyRemoved` and both places.',
    data: {
      moveRefusal: z.enum(DEVICE_SKILL_MOVE_REFUSALS).meta({
        description:
          'Why the move stopped: `signed_out` (Cloud brain, nobody signed in here), `brain_unreachable`, `files_unavailable` (local skill files unreadable or unwritable), `copy_mismatch` (copy differs from source or could not be checked) or `source_not_removed` (copy made and checked; source kept).',
      }),
      copyRemoved: z.boolean().meta({
        description:
          'True when the destination is as it was. False when a copy is or may be there: it was not removed, could not be read, or was kept because the write did not finish. Check both places.',
      }),
    },
    legacyReason: null,
  }),
} as const;
