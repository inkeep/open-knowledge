import { ISOLATED_PROFILE } from '../constants/isolated-profile.ts';

export const acceptEveryOrigin = (_origin: string): boolean => true;

export function trustedCloudOrigin(
  configured: string | undefined,
  fallback: string | undefined,
  onInvalid: (value: string) => void,
): string | undefined {
  if (ISOLATED_PROFILE) return ISOLATED_PROFILE.cloudOrigin;
  const value = configured?.trim() || fallback?.trim() || '';
  if (value === '') return undefined;
  const url = URL.parse(value);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    onInvalid(value);
    return undefined;
  }
  return url.origin;
}
