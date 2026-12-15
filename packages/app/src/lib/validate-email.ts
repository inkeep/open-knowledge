import { z } from 'zod';

const InvitableEmailSchema = z.email().max(254);

export function isValidContactEmail(value: string): boolean {
  return z.email().safeParse(value).success;
}

export function isInvitableEmail(value: string): boolean {
  return InvitableEmailSchema.safeParse(value).success;
}

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}
