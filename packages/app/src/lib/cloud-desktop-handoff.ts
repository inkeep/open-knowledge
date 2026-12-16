import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { buildOpenInDesktopLink } from '@inkeep/openknowledge-core/cloud-desktop-link';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrowserNavigator, isMobileBrowser } from './mobile-browser';

export function isCloudDesktopBrowser(navigator: BrowserNavigator): boolean {
  return (
    !isMobileBrowser(navigator) && /Macintosh|Mac OS X|Linux|Windows NT/i.test(navigator.userAgent)
  );
}

export function cloudDesktopHandoffUrl(
  origin: string,
  brainId: string | null,
  path: DocumentPath | null,
  anchor?: string | null,
): string | null {
  if (brainId === null || path === null || !origin.startsWith('https://')) return null;
  return buildOpenInDesktopLink(cloudBrainBaseUrl(origin, brainId), {
    path,
    ...(anchor ? { anchor } : {}),
  });
}
