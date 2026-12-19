export const CLOUD_APP_DOWNLOAD_URL = 'https://openknowledge.ai/download/cloud';
export const PUBLIC_RELEASES_URL = 'https://github.com/inkeep/openknowledge/releases';
export const APP_DOWNLOAD_PAGE_URL = 'https://openknowledge.ai/download';
export const BETA_DOWNLOAD_PAGE_URL = 'https://openknowledge.ai/download/beta';
export const BETA_RELEASES_PAGE_URL = `${PUBLIC_RELEASES_URL}?q=beta&expanded=true`;

export function releaseUrlFor(version: string): string {
  return `${PUBLIC_RELEASES_URL}/tag/v${encodeURIComponent(version)}`;
}
