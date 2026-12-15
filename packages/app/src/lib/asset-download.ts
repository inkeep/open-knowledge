import {
  assetDownloadName,
  displayNameWithServedExtension,
} from '@inkeep/openknowledge-core/asset-type';
import { SIDEBAR_TEXT_ASSET_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import type { SavedFileSource } from '@inkeep/openknowledge-core/desktop-bridge';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  attachmentAssetHref,
  namedAttachmentAssetHref,
  toDesktopAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { msg } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { getPageListCache } from '@/editor/page-list-cache';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';
import { getControlPlane } from '@/lib/brain-capabilities';
import { openExternalUrl } from '@/lib/external-link';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { localPageServer } from './brain-scope';

export function attachmentHref(assetRequestHref: string): string {
  if (getControlPlane().kind !== 'cloud') return assetRequestHref;
  return attachmentAssetHref(assetRequestHref);
}

function migratedFileLink(url: string): string | null {
  const migrated = toDesktopAssetHref(url);
  return migrated === url ? null : migrated;
}

export function fileLinkOpenAddress(url: string): string {
  const migrated = migratedFileLink(url);
  return migrated === null ? url : new URL(migrated, window.location.href).href;
}

export function fileDownloadHref(src: string): string {
  if (!src.startsWith('/')) {
    const migrated = migratedFileLink(src);
    return migrated === null ? src : attachmentHref(migrated);
  }
  if (/^\/[\t\r\n]*[\\/]/.test(src)) return src;
  if (getControlPlane().kind !== 'cloud' && localPageServer()?.brainId === undefined) return src;
  return attachmentHref(toDesktopAssetHref(src));
}

function servedNameOf(suggestedName: string, assetPath: string | null | undefined): string {
  const assetClass =
    assetPath === undefined || assetPath === null
      ? undefined
      : getPageListCache()?.assetClasses?.get(assetPath);
  return assetClass === undefined ? suggestedName : assetDownloadName(suggestedName, assetClass);
}

export function displayedNameDownloadName(
  displayedName: string,
  storedName: string,
  assetPath: string | null,
): string {
  return displayNameWithServedExtension(displayedName, servedNameOf(storedName, assetPath));
}

function withRequestedDownloadName(href: string, served: string): string {
  if (getControlPlane().kind !== 'cloud') return href;
  if (new URL(href, window.location.href).origin !== window.location.origin) return href;
  return namedAttachmentAssetHref(href, served);
}

function savedFileSource(
  href: string,
  assetPath: string,
  version: string | undefined,
): SavedFileSource {
  if (getControlPlane().kind !== 'cloud') {
    return { host: 'device', address: new URL(href, window.location.href).href };
  }
  return version === undefined
    ? { host: 'cloud', path: assetPath }
    : { host: 'cloud', path: assetPath, version };
}

function showDownloadFailed(served: string, explanation?: ReactElement): void {
  toast.show({
    title: renderLocalizedMessage(msg({ message: "Couldn't download {name}" }), {
      name: renderEntityName(served),
    }),
    description: explanation,
    tone: 'error',
  });
}

function saveThroughDesktop(
  desktop: NonNullable<typeof window.okDesktop>,
  served: string,
  source: SavedFileSource,
): void {
  const name = renderEntityName(served);
  const failed = () => showDownloadFailed(served);
  void desktop.shell.saveFile({ name: served, source }).then((result) => {
    if (result.status === 'failed') failed();
    else if (result.status === 'saved')
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Downloaded {name}' }), { name }),
        tone: 'success',
      });
  }, failed);
}

function showDownloadRefused(served: string): void {
  showDownloadFailed(
    served,
    renderLocalizedMessage(msg`This file's link isn't a web address, so it can't be downloaded.`),
  );
}

export function resolvesToWebAddress(href: string): boolean {
  const protocol = URL.parse(href, document.baseURI)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

type DownloadArguments =
  | [outsideAddress: string, suggestedName: string, assetPath?: null]
  | [browserHref: string, suggestedName: string, assetPath: string, version?: string];

export function triggerDownload(
  ...[href, suggestedName, assetPath, version]: DownloadArguments
): void {
  const served = servedNameOf(suggestedName, assetPath);
  const desktop = window.okDesktop;
  if (desktop !== undefined) {
    if (assetPath === undefined || assetPath === null) {
      const address = URL.parse(href, window.location.href)?.href;
      if (address === undefined || !isSafeNavigationUrl(address)) {
        showDownloadRefused(served);
        return;
      }
      openExternalUrl(address);
      return;
    }
    saveThroughDesktop(desktop, served, savedFileSource(href, assetPath, version));
    return;
  }
  if (!resolvesToWebAddress(href)) {
    showDownloadRefused(served);
    return;
  }
  const link = document.createElement('a');
  link.href = withRequestedDownloadName(href, served);
  link.download = stripNameForDownload(served);
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function downloadsInsteadOfOpening(ext: string, byteLength: number | undefined): boolean {
  return (
    byteLength !== undefined &&
    byteLength > ASSET_TEXT_MAX_BYTES &&
    SIDEBAR_TEXT_ASSET_EXTENSIONS.has(ext.toLowerCase())
  );
}
