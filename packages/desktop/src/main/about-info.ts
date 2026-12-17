import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import type { OkAboutInfo } from '@inkeep/openknowledge-core/desktop-bridge';
import { PUBLIC_RELEASES_URL, releaseUrlFor } from '../shared/release-links.ts';

export function buildAboutInfo({
  version,
  variant,
  updateChecksAvailable,
  updateEligibility,
}: {
  version: string;
  variant: { readonly productName: string };
  updateEligibility?: 'vendor' | 'self-managed' | undefined;
  updateChecksAvailable: boolean;
}): OkAboutInfo {
  const base = {
    productName: variant.productName,
    version,
    releasesUrl: PUBLIC_RELEASES_URL,
    releaseNotesUrl:
      updateEligibility === 'self-managed' || version === CLIENT_RUNTIME_VERSION_FALLBACK
        ? PUBLIC_RELEASES_URL
        : releaseUrlFor(version),
  };
  if (updateEligibility === 'self-managed') return { ...base, updateChecks: 'not-applicable' };
  return updateChecksAvailable
    ? { ...base, updateChecks: 'available' }
    : { ...base, updateChecks: 'unavailable' };
}
