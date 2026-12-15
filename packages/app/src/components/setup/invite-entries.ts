import { isInvitableEmail } from '@/lib/validate-email';

export type InviteEntryProblem = 'invalid' | 'own-email';

type InviteEntryCheck =
  | { readonly email: string; readonly problem: null }
  | { readonly email: null; readonly problem: InviteEntryProblem };

export function checkInviteEntry(entry: string, ownEmail: string): InviteEntryCheck {
  const trimmed = entry.trim();
  if (!isInvitableEmail(trimmed)) return { email: null, problem: 'invalid' };
  const email = trimmed.toLowerCase();
  if (email === ownEmail.trim().toLowerCase()) return { email: null, problem: 'own-email' };
  return { email, problem: null };
}
