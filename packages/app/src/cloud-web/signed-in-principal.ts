import type { PrincipalIdentity } from '@/lib/principal-identity';
import type { SignedInAccount } from './shell-data';

export function signedInPrincipal(
  account: Pick<SignedInAccount, 'userId' | 'name' | 'email' | 'image'>,
  createdAt: string,
): PrincipalIdentity {
  return {
    id: account.userId,
    displayName: account.name,
    displayEmail: account.email,
    ...(account.image === null ? {} : { displayImage: account.image }),
    display_name: account.name,
    display_email: account.email,
    source: 'authenticated',
    createdAt,
  };
}
