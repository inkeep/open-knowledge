import { createHash, timingSafeEqual } from 'node:crypto';
import { directoryResolver } from '@inkeep/openknowledge-server';

export function localTokenResolver(token: string, principalId: string) {
  if (!token.trim() || !principalId.trim())
    throw new Error('A token and principal ID are required');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expected = digest(token);
  return directoryResolver((credential) =>
    timingSafeEqual(expected, digest(credential)) ? principalId : null,
  );
}
