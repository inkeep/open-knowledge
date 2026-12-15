import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export function isolatedKeyringService(
  keyringService: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const profile = env.OK_LOCAL_DEV_PROFILE;
  if (profile === undefined) return keyringService;
  return `${keyringService}-dev-${createHash('sha256').update(resolve(profile)).digest('hex').slice(0, 16)}`;
}
