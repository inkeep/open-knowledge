import { skillFileLivePath } from '@inkeep/openknowledge-core/constants/cc1';
import {
  ASSET_EXTENSIONS,
  mediaKindForSidebarAssetExtension,
} from '@inkeep/openknowledge-core/constants/upload';
import { formatDocRoute, parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { publicApiNotFoundResource } from '@inkeep/openknowledge-core/public-api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import {
  assertNeverLinkTarget,
  buildRelativeMarkdownHref,
  type ClassifiedLinkTarget,
  classifyMarkdownHref,
  type DocLinkTarget,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { decodeHrefAnchor } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { t } from '@lingui/core/macro';
import { currentRoute, pushRoute, routeHref } from '@/lib/app-route';
import {
  forgetAwaitedListedAddress,
  stillAwaits,
  writeAddressOnceListed,
} from '@/lib/followed-rename-address';
import { toast } from '@/lib/toast';
import { linkAddress } from '../components/page-address';
import { brainCapabilities } from '../lib/brain-capabilities';
import { isCloudBrain } from '../lib/cloud-connection-copy';
import {
  hashFromAssetPath,
  hashFromDocPath,
  hashFromFolderPath,
  hashFromListedDocOrNewPage,
  hashFromStudioPath,
  hashIfListed,
  isSameHash,
  skillFileFromHash,
} from '../lib/doc-hash';
import { documentPathOf } from '../lib/document-paths';
import { asksForNewWindow, openExternalUrl } from '../lib/external-link';
import { readLocalSingleFileHost } from '../lib/local-single-file-host';
import { requestRepeatAnchorNavigation } from './anchor-navigation-event';
import { dispatchAssetClick } from './asset-dispatch';
import type { AssetClickContext } from './asset-dispatch/types.ts';
import { opensFileUrlLink } from './file-url-link-click';
import {
  currentDocumentIndex,
  getPageListCache,
  type PageListCacheSnapshot,
  requestPageListRefresh,
} from './page-list-cache';
import { isSafeNavigationUrl } from './safe-navigation-url';

export function currentLinkSourcePath(locationHash = currentRoute()): string {
  const route = parseDocRoute(locationHash);
  switch (route?.kind) {
    case 'doc':
      return currentDocumentIndex().listedPath(route.path) ?? '';
    case 'artifact':
      return route.documentPath;
    case 'asset':
      return route.assetPath;
    case 'skills':
      return route.documentPath ?? '';
    case 'skill-file': {
      const skillFile = skillFileFromHash(locationHash);
      return skillFile ? skillFileLivePath(skillFile.scope, skillFile.name, skillFile.path) : '';
    }
    default:
      return '';
  }
}

export function classifyCurrentMarkdownHref(
  href: string,
  locationHash = currentRoute(),
): ClassifiedLinkTarget | null {
  return classifyMarkdownHref(href, currentLinkSourcePath(locationHash));
}

function linkedHash(
  documentPath: string,
  anchor: string | null,
  pageList: PageListCacheSnapshot | null,
): string | null {
  if (pageList === null) return hashIfListed(currentDocumentIndex(), documentPath, anchor);
  const address = linkAddress(documentPath, pageList);
  return address.kind === 'folder'
    ? hashFromFolderPath(address.folderPath, anchor)
    : hashFromListedDocOrNewPage(
        pageList.documentIndex ?? currentDocumentIndex(),
        pageList.pages,
        address.documentPath,
        anchor,
      );
}

export function toInternalHashHref(
  { documentPath, anchor }: Pick<DocLinkTarget, 'documentPath' | 'anchor'>,
  pageList: PageListCacheSnapshot | null = getPageListCache(),
): string | null {
  return linkedHash(documentPath, anchor, pageList);
}

export function toMarkdownTargetHashHref(
  { documentPath, anchor }: Pick<DocLinkTarget, 'documentPath' | 'anchor'>,
  pageList: PageListCacheSnapshot | null = getPageListCache(),
): string | null {
  return linkedHash(documentPath, anchor === null ? null : decodeHrefAnchor(anchor), pageList);
}

export function openMarkdownTargetInNewTab(
  target: Pick<DocLinkTarget, 'documentPath' | 'anchor'>,
): void {
  const href = toMarkdownTargetHashHref(target);
  if (href !== null) openHashHrefInNewTab(href);
}

export async function pushLinkedHashOnceListed(
  documentPath: string,
  linkedHashOf: () => string | null,
): Promise<void> {
  const awaited = writeAddressOnceListed(linkedHashOf, pushRoute);
  if (awaited === null) return;
  await documentPathOf(documentPath).catch((error: unknown) => {
    if (!stillAwaits(awaited)) return;
    forgetAwaitedListedAddress();
    if (publicApiNotFoundResource(error) === 'document') return;
    toast.show({
      title: t`Couldn't check this link.`,
      tone: 'error',
      scope: 'brain',
      actions: {
        main: {
          kind: 'retry',
          label: t`Try again`,
          onSelect: () => {
            requestPageListRefresh();
            void pushLinkedHashOnceListed(documentPath, linkedHashOf);
          },
        },
      },
    });
  });
}

export function openHashHrefInNewTab(href: string): void {
  if (href.startsWith('#')) {
    window.open(routeHref(href), '_blank', 'noopener,noreferrer');
  } else if (isSafeNavigationUrl(href)) {
    window.open(href, '_blank', 'noopener,noreferrer');
  } else {
    console.warn('[safe-nav] blocked non-safe scheme:', href);
  }
}

export function openLinkInNewTab(href: string): void {
  if (href.startsWith('#')) openHashHrefInNewTab(href);
  else openExternalUrl(href, { newWindow: true });
}

function navigateToInternalHashHref(
  resolved: Pick<DocLinkTarget, 'documentPath' | 'anchor'>,
): void {
  const href = toMarkdownTargetHashHref(resolved);
  if (href !== null && resolved.anchor && isSameHash(currentRoute(), href)) {
    requestRepeatAnchorNavigation();
    return;
  }
  void pushLinkedHashOnceListed(resolved.documentPath, () => toMarkdownTargetHashHref(resolved));
}

export function openInternalHashHrefInNewTab(
  resolved: Pick<DocLinkTarget, 'documentPath' | 'anchor'>,
): void {
  const href = toInternalHashHref(resolved);
  if (href !== null) openHashHrefInNewTab(href);
}

function navigateToAssetPreview(assetPath: string): void {
  pushRoute(hashFromAssetPath(assetPath));
}

interface AssetLinkTarget {
  url: string;
  brainRelPath: string;
  ext: string;
  title: string;
}

interface ActivateAssetLinkParams extends AssetLinkTarget {
  newTab: boolean;
}

interface ActivateAssetLinkDeps {
  navigate?: (assetPath: string) => void;
  dispatch?: typeof dispatchAssetClick;
}

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;

function isRelativePathReference(url: string): boolean {
  return !URL_SCHEME.test(url) && !url.startsWith('/') && !url.startsWith('#');
}

function servedFileHref(brainRelPath: string, url: string): string {
  if (!isRelativePathReference(url)) return url;
  const suffixAt = url.search(/[?#]/);
  const suffix = suffixAt === -1 ? '' : url.slice(suffixAt);
  if (/[#?]/.test(brainRelPath)) {
    const fragmentAt = suffix.indexOf('#');
    return `${assetHref(brainRelPath)}${fragmentAt === -1 ? '' : suffix.slice(fragmentAt)}`;
  }
  return `./${brainRelPath.split('/').map(encodeURI).join('/')}${suffix}`;
}

function dispatchAssetInNewTab(
  { url, brainRelPath, ext, title }: AssetLinkTarget,
  dispatch: typeof dispatchAssetClick,
  handOff: Pick<AssetClickContext, 'keepInApp'>,
): void {
  const excalidraw = mediaKindForSidebarAssetExtension(ext) === 'excalidraw';
  if (excalidraw && brainCapabilities().textDocuments === 'by-name') {
    openHashHrefInNewTab(hashFromDocPath(storedDocumentPath(brainRelPath)));
    return;
  }
  void dispatch({
    url:
      isCloudBrain() || !ASSET_EXTENSIONS.has(ext)
        ? hashFromAssetPath(brainRelPath)
        : servedFileHref(brainRelPath, url),
    brainRelPath,
    ext,
    title,
    forceOsDelegation: true,
    ...handOff,
    ...(excalidraw && { keepInApp: true }),
  });
}

export function activateAssetLink(
  { newTab, ...target }: ActivateAssetLinkParams,
  deps: ActivateAssetLinkDeps = {},
): void {
  if (newTab) {
    dispatchAssetInNewTab(target, deps.dispatch ?? dispatchAssetClick, {});
    return;
  }
  (deps.navigate ?? navigateToAssetPreview)(target.brainRelPath);
}

export function openAssetLinkInNewTab(target: AssetLinkTarget): void {
  dispatchAssetInNewTab(target, dispatchAssetClick, { keepInApp: true });
}

export function shouldOpenInNewTab(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
  return event.metaKey || event.ctrlKey;
}

interface ChipLinkActivationEvent {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly detail: number;
  preventDefault(): void;
}

export type ChipLinkNavigation = (newTab: boolean, repeat: boolean, newWindow?: boolean) => boolean;

export function handleChipLinkClick(
  event: Omit<ChipLinkActivationEvent, 'button'>,
  onNavigate: ChipLinkNavigation,
  onClose: () => void,
): void {
  const newTab = shouldOpenInNewTab(event);
  if (!onNavigate(newTab, event.detail > 1, asksForNewWindow(event))) return;
  event.preventDefault();
  if (!newTab) onClose();
}

export function chipLinkActivation(
  onNavigate: ChipLinkNavigation,
  onClose: () => void,
  href: string | null = null,
): {
  readonly onClick: (event: ChipLinkActivationEvent) => void;
  readonly onAuxClick: (event: ChipLinkActivationEvent) => void;
} {
  return {
    onClick: (event) => handleChipLinkClick(event, onNavigate, onClose),
    onAuxClick: (event) => {
      if (event.button !== 1) return;
      const opensHere =
        readLocalSingleFileHost() === 'desktop' || (href !== null && opensFileUrlLink(href));
      if (opensHere && onNavigate(true, event.detail > 1)) event.preventDefault();
    },
  };
}

export function sectionHashHref(
  anchor: string,
  documentPath: string,
  locationHash = currentRoute(),
  pageList: PageListCacheSnapshot | null = getPageListCache(),
): string | null {
  const route = parseDocRoute(locationHash);
  return route?.kind === 'skills' && route.documentPath === documentPath
    ? hashFromStudioPath(documentPath, decodeHrefAnchor(anchor))
    : toMarkdownTargetHashHref({ documentPath, anchor }, pageList);
}

function navigateToAnchorHref(anchor: string, locationHash = currentRoute()): void {
  const route = parseDocRoute(locationHash);
  if (route?.kind === 'doc' || route?.kind === 'artifact') {
    const href = formatDocRoute(route, { anchor: decodeHrefAnchor(anchor) });
    if (isSameHash(currentRoute(), href)) {
      requestRepeatAnchorNavigation();
      return;
    }
    pushRoute(href);
    return;
  }
  if (route?.kind !== 'skills' || route.documentPath === undefined) return;
  const href = hashFromStudioPath(route.documentPath, decodeHrefAnchor(anchor));
  if (isSameHash(currentRoute(), href)) {
    requestRepeatAnchorNavigation();
    return;
  }
  pushRoute(href);
}

export function navigateToSection(anchor: string, documentPath: string): void {
  const route = parseDocRoute(currentRoute());
  const shownPath =
    route?.kind === 'doc'
      ? currentDocumentIndex().listedPath(route.path)
      : route?.kind === 'artifact' || route?.kind === 'skills'
        ? route.documentPath
        : null;
  const showsAnotherPage = shownPath !== null && shownPath !== documentPath;
  if (showsAnotherPage)
    void pushLinkedHashOnceListed(documentPath, () => sectionHashHref(anchor, documentPath));
  else navigateToAnchorHref(anchor);
}

export function navigateToMarkdownTarget(
  target: Exclude<ClassifiedLinkTarget, { kind: 'asset' }>,
  locationHash = currentRoute(),
): void {
  switch (target.kind) {
    case 'doc':
      navigateToInternalHashHref(target);
      return;
    case 'anchor':
      navigateToAnchorHref(target.anchor, locationHash);
      return;
    case 'external':
      openExternalUrl(target.url);
      return;
    default:
      assertNeverLinkTarget(target);
  }
}

export function buildCurrentRelativeMarkdownHref(
  targetPath: string,
  anchor: string | null,
  locationHash = currentRoute(),
): string {
  return buildRelativeMarkdownHref(currentLinkSourcePath(locationHash), targetPath, anchor);
}
