import * as z from 'zod';
import { readingHyphenatedSpellings } from '../../../schemas/api/earlier-spellings.ts';

export const SKILL_MOVE_STATE_CODES = [
  'nothing_written',
  'destination_removed',
  'destination_stray',
  'destination_retained',
  'destination_retained_blocking',
  'destination_unreadable',
  'partially_applied',
] as const;

export const SKILL_SOURCE_STATE_CODES = ['intact', 'lossy', 'unknown'] as const;

export const SKILL_RETENTION_LEDGER_CODES = ['unreadable', 'occupant_unverifiable'] as const;

export const SkillMoveStateSchema = readingHyphenatedSpellings(
  z.enum(SKILL_MOVE_STATE_CODES),
  SKILL_MOVE_STATE_CODES,
);

export const SkillRetentionLedgerSchema = readingHyphenatedSpellings(
  z.enum(SKILL_RETENTION_LEDGER_CODES),
  SKILL_RETENTION_LEDGER_CODES,
);

export const SKILL_MOVE_FIELDS = {
  moveState: SkillMoveStateSchema.optional().meta({
    description:
      'Sent when a skill move between scopes failed: the state of the files afterward. `nothing_written` means no files changed. Other values describe the destination or indicate a partial move.',
  }),
  droppedLocations: z.array(z.string()).optional().meta({
    description:
      'Sent when a skill move between scopes failed: source installations removed before the failure. Reinstalling at the destination copies the retained files to additional locations.',
  }),
  sourceState: z.enum(SKILL_SOURCE_STATE_CODES).optional().meta({
    description:
      'Sent when a skill move could not remove its source: the state of the source. If `intact`, the retained copy is redundant. Otherwise, compare both copies before deleting either.',
  }),
  detail: z.string().optional().meta({
    description:
      'Sent when a skill move between scopes failed for a named reason, such as `SAME_STORAGE` when the source and destination are the same folder.',
  }),
  retentionLedger: SkillRetentionLedgerSchema.optional().meta({
    description:
      'Sent when the server could not verify whether an earlier skill move left the copy at the destination. Compare it with the source before deleting it.',
  }),
};
