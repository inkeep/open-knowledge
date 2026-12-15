import { BROWSER_FAMILIES, OS_FAMILIES } from '@inkeep/openknowledge-core/user-agent';

export function browserSessionName(
  userAgent: string | null,
  labels: { readonly unknown: string; readonly on: (browser: string, os: string) => string },
): string {
  const ua = userAgent ?? '';
  const browser = BROWSER_FAMILIES.find(([pattern]) => pattern.test(ua));
  if (browser === undefined) return labels.unknown;
  const os = OS_FAMILIES.find(([pattern]) => pattern.test(ua));
  return os === undefined ? browser[1] : labels.on(browser[1], os[1]);
}
