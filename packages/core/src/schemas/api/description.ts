import { z } from 'zod';
import { holdsUnsafeNameCharacter } from '../../unsafe-name-characters.ts';

export const DESCRIPTION_MAX_LENGTH = 300;

export const DESCRIPTION_TEXT_RULE =
  'One trimmed line without controls, bidi controls, `U+200B`, `U+FEFF` or stray tag characters; joined emoji and flags are allowed.';

export const DescriptionSchema = z
  .string()
  .trim()
  .max(DESCRIPTION_MAX_LENGTH)
  .refine((value) => !holdsUnsafeNameCharacter(value), {
    error:
      'Write the description on one line, with no control, line or paragraph separator, bidirectional, zero-width space, byte-order mark or stray tag characters (flag emoji are allowed)',
  });
