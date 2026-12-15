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
  DEVICE_SKILL_MOVE_REFUSED: defineCause('DEVICE_SKILL_MOVE_REFUSED', {
    status: 409,
    retryable: false,
    summary:
      'Moving the skill between a brain and Global did not finish. Check `copyRemoved` and both places before moving it again.',
    data: {
      moveRefusal: z.enum(DEVICE_SKILL_MOVE_REFUSALS).meta({
        description:
          'Why the move stopped: `signed_out` (Cloud brain, nobody signed in here), `brain_unreachable`, `files_unavailable` (local skill files unreadable or unwritable), `copy_mismatch` (copy differs from source or could not be checked) or `source_not_removed` (copy made and checked; source kept).',
      }),
      copyRemoved: z.boolean().meta({
        description:
          'True when the destination is as it was. False when a copy is or may be there: it was not removed, could not be read, or was kept because the write did not finish. Check both places before moving again.',
      }),
    },
    legacyReason: null,
  }),
} as const;
