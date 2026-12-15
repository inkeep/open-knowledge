import type { OkAboutInfo } from '@inkeep/openknowledge-core/desktop-bridge';
import { PUBLIC_RELEASES_URL, releaseUrlFor } from '../shared/release-links.ts';

export function buildAboutInfo({
  version,
  variant,
  updateChecksAvailable,
}: {
  version: string;
  variant: { readonly productName: string };
  updateChecksAvailable: boolean;
}): OkAboutInfo {
  const base = {
    productName: variant.productName,
    version,
    releasesUrl: PUBLIC_RELEASES_URL,
    releaseNotesUrl: releaseUrlFor(version),
  };
  return updateChecksAvailable
    ? { ...base, updateChecks: 'available' }
    : { ...base, updateChecks: 'unavailable' };
}
