import { z } from 'zod';
import { CloudAuthError } from './errors.ts';

const AccountTokenSchema = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.number(),
  clientId: z.string().min(1),
  issuer: z.url(),
  accountId: z.string().min(1).optional(),
});

export const AccountTokenResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('token'), token: AccountTokenSchema }),
  z.object({
    kind: z.enum(['signed-out', 'sign-in-required', 'renewal-failed', 'timeout', 'unavailable']),
  }),
]);

export type AccountToken = z.infer<typeof AccountTokenSchema>;
export type AccountTokenResult = z.infer<typeof AccountTokenResultSchema>;

export function accountTokenOrThrow(result: AccountTokenResult): AccountToken | null {
  switch (result.kind) {
    case 'token':
      return result.token;
    case 'signed-out':
      return null;
    case 'sign-in-required':
      throw new CloudAuthError('sign-in-required', 'Sign in to your account to continue.');
    case 'renewal-failed':
      throw new CloudAuthError(
        'token-refresh-failed',
        'Account access is temporarily unavailable.',
      );
    case 'timeout':
    case 'unavailable':
      throw new CloudAuthError('cloud-unreachable', 'Account sign-in could not be reached.');
  }
}
