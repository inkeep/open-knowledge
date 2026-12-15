import { z } from 'zod';
import { holdsUnsafeNameCharacter } from './unsafe-name-characters.ts';

export const ACCOUNT_NAME_MAX_LENGTH = 120;

const RENDERS_BLANK = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{White_Space}⠀]/gu;

function nameText(value: string): string | undefined {
  const name = value.trim();
  return name.replace(RENDERS_BLANK, '') !== '' && !holdsUnsafeNameCharacter(name)
    ? name
    : undefined;
}

export function accountName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = nameText(value);
  return name !== undefined && name.length <= ACCOUNT_NAME_MAX_LENGTH ? name : undefined;
}

export const ACCOUNT_NAME_INVALID_MESSAGE = `Choose a name of 1 to ${ACCOUNT_NAME_MAX_LENGTH} characters, with at least one visible character and no control, line or paragraph separator, bidirectional, zero-width space, byte-order mark or stray tag characters (flag emoji are allowed)`;

export const CustomAccountNameSchema = z
  .string()
  .refine((value) => value.trim() === '' || nameText(value) !== undefined, {
    error: ACCOUNT_NAME_INVALID_MESSAGE,
  });

export type CustomNameDecision =
  | { readonly kind: 'set'; readonly customName: string | null }
  | { readonly kind: 'too_long' }
  | { readonly kind: 'invalid' };

export function decideCustomName(written: unknown, signInName: unknown): CustomNameDecision {
  if (written === null) return { kind: 'set', customName: null };
  if (typeof written !== 'string') return { kind: 'invalid' };
  const trimmed = written.trim();
  if (trimmed === '' || trimmed === signInName) return { kind: 'set', customName: null };
  const name = nameText(written);
  if (name === undefined) return { kind: 'invalid' };
  if (name.length > ACCOUNT_NAME_MAX_LENGTH) return { kind: 'too_long' };
  return { kind: 'set', customName: name };
}
