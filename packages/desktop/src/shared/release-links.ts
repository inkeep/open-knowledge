import { PUBLIC_RELEASES_URL } from '@inkeep/openknowledge-core/cloud-constants';
import { desktopDownloadUrl } from '@inkeep/openknowledge-core/constants/product';
import { type DesktopVariantIdentity, usesLegacyBetaInstallers } from './desktop-variant.ts';

export { PUBLIC_RELEASES_URL };

export function releaseUrlFor(version: string): string {
  return `${PUBLIC_RELEASES_URL}/tag/v${encodeURIComponent(version)}`;
}

export function manualDownloadUrl(
  variant: Pick<DesktopVariantIdentity, 'name' | 'feedChannel'>,
  platform: string,
): string {
  const installer = usesLegacyBetaInstallers(variant) ? 'legacy-beta' : variant.name;
  return desktopDownloadUrl(installer, platform);
}
