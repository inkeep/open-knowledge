import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  assertNeverLinkTarget,
  classifyMarkdownHref,
  extractAssetExtension,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import {
  decodeHrefAnchor,
  decodeHrefPath,
} from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { resolveLinkTargetIntent } from '@/components/link-target-intent';
import { hrefOfRoute, routeHref } from '@/lib/app-route';
import { fileLinkOpenAddress } from '@/lib/asset-download';
import { hashFromAssetPath, hashFromDocPath, pathOfPageToCreate } from '@/lib/doc-hash';
import { openExternalUrl } from '@/lib/external-link';
import { resolveAssetHrefPath, resolveDocumentForFileHref } from './extensions/link-resolution';
import {
  activateAssetLink,
  navigateToMarkdownTarget,
  navigateToSection,
  openHashHrefInNewTab,
  openMarkdownTargetInNewTab,
  sectionHashHref,
  toMarkdownTargetHashHref,
} from './internal-link-helpers';
import type { PageListCacheSnapshot } from './page-list-cache';
import { isSafeNavigationUrl } from './safe-navigation-url';

export type LinkMarkAssetActivation =
  | { kind: 'not-asset' }
  | { kind: 'refused' }
  | { kind: 'asset'; url: string; ext: string; literal: boolean; brainRelPath: string };

export function resolveLinkMarkAssetActivation(params: {
  href: string;
  sourceForm: unknown;
  docName: string;
  classified: ReturnType<typeof classifyMarkdownHref>;
}): LinkMarkAssetActivation {
  const { href, sourceForm, docName, classified } = params;
  const hrefExt = extractAssetExtension(href);
  const isWikiEmbed = sourceForm === 'wikiembed';
  if (classified?.kind !== 'asset' && !(isWikiEmbed && hrefExt !== null)) {
    return { kind: 'not-asset' };
  }
  const url = classified?.kind === 'asset' ? classified.url : href;
  const ext = classified?.kind === 'asset' ? classified.ext : (hrefExt ?? '');
  const literal = isWikiEmbed;
  const brainRelPath = resolveAssetBrainPath(url, docName, { literal });
  if (!brainRelPath) return { kind: 'refused' };
  return { kind: 'asset', url, ext, literal, brainRelPath };
}

type AssetLinkActivationTarget = Omit<Parameters<typeof activateAssetLink>[0], 'newTab'>;

function activationTarget(
  url: string,
  brainRelPath: string,
  ext: string,
): AssetLinkActivationTarget {
  return { url, brainRelPath, ext, title: brainRelPath.split('/').pop() ?? url };
}

export function resolveStoredAssetActivation(
  activation: { url: string; ext: string; literal: boolean; brainRelPath: string },
  docName: string,
  cache: PageListCacheSnapshot,
): AssetLinkActivationTarget | null {
  const { url, ext, literal, brainRelPath } = activation;
  if (cache.assetPaths === undefined && cache.filePaths === undefined) {
    return activationTarget(url, brainRelPath, ext);
  }
  const stored = resolveAssetHrefPath(url, docName, cache.assetPaths, cache.filePaths, { literal });
  return stored === null ? null : activationTarget(url, stored, ext);
}

export function resolveTrackedFileActivation(
  href: string,
  docName: string,
  cache: PageListCacheSnapshot | null,
): AssetLinkActivationTarget | null {
  if (cache === null) return null;
  const stored = resolveAssetHrefPath(href, docName, cache.assetPaths, cache.filePaths, {
    literal: false,
  });
  return stored === null ? null : activationTarget(href, stored, extractAssetExtension(href) ?? '');
}

export type MarkdownLinkDestination =
  | { readonly kind: 'page'; readonly docName: string; readonly anchor: string | null }
  | { readonly kind: 'section'; readonly anchor: string }
  | { readonly kind: 'file'; readonly file: AssetLinkActivationTarget }
  | { readonly kind: 'external'; readonly url: string }
  | {
      readonly kind: 'unlisted-page';
      readonly docName: string;
      readonly path: DocumentPath | null;
      readonly anchor: string | null;
    }
  | { readonly kind: 'unlisted-file'; readonly brainRelPath: string };

function pathAskedFor(href: string, docName: string): DocumentPath | null {
  const pathPart = href.split(/[?#]/)[0] ?? '';
  const suffix = /\.mdx?$/i.exec(decodeHrefPath(pathPart))?.[0];
  return suffix === undefined
    ? pathOfPageToCreate(docName)
    : storedDocumentPath(`${docName}${suffix}`);
}

export function resolveMarkdownLink({
  href,
  sourceForm,
  docName,
  cache,
}: {
  href: string;
  sourceForm?: unknown;
  docName: string;
  cache: PageListCacheSnapshot | null;
}): MarkdownLinkDestination | null {
  const target = classifyMarkdownHref(href, docName);
  const activation = resolveLinkMarkAssetActivation({
    href,
    sourceForm,
    docName,
    classified: target,
  });
  if (activation.kind === 'refused') return null;
  if (activation.kind === 'asset') {
    const { url, literal, brainRelPath } = activation;
    if (cache === null) return { kind: 'unlisted-file', brainRelPath };
    const file = resolveStoredAssetActivation(activation, docName, cache);
    if (file !== null) return { kind: 'file', file };
    const documentName = resolveDocumentForFileHref(url, docName, cache.pages, { literal });
    return documentName === undefined
      ? { kind: 'unlisted-file', brainRelPath }
      : { kind: 'page', docName: documentName, anchor: null };
  }

  if (!target) return null;

  switch (target.kind) {
    case 'asset':
      return null;
    case 'doc': {
      const { docName: targetDocName, anchor } = target;
      const intent = resolveLinkTargetIntent(targetDocName, {
        pages: cache?.pages ?? new Set<string>(),
        folderPaths: cache?.folderPaths ?? new Set<string>(),
      });
      if (intent.kind !== 'create') return { kind: 'page', docName: targetDocName, anchor };
      const file = resolveTrackedFileActivation(href, docName, cache);
      return file === null
        ? {
            kind: 'unlisted-page',
            docName: targetDocName,
            path: pathAskedFor(href, targetDocName),
            anchor,
          }
        : { kind: 'file', file };
    }
    case 'anchor':
      return { kind: 'section', anchor: target.anchor };
    case 'external':
      return { kind: 'external', url: target.url };
    default:
      return assertNeverLinkTarget(target);
  }
}

export function openMarkdownLink(
  destination: MarkdownLinkDestination,
  {
    docName,
    newTab,
    newWindow = newTab,
  }: { docName: string; newTab: boolean; newWindow?: boolean },
): boolean {
  switch (destination.kind) {
    case 'page':
      if (newTab) openMarkdownTargetInNewTab(destination);
      else navigateToMarkdownTarget({ ...destination, kind: 'doc' });
      return true;
    case 'section':
      if (newTab) {
        const href = sectionHashHref(destination.anchor, docName);
        if (href !== null) openHashHrefInNewTab(href);
      } else navigateToSection(destination.anchor, docName);
      return true;
    case 'file':
      activateAssetLink({ ...destination.file, newTab });
      return true;
    case 'external': {
      const url = fileLinkOpenAddress(destination.url);
      if (!isSafeNavigationUrl(url)) return false;
      openExternalUrl(url, { newWindow });
      return true;
    }
    case 'unlisted-page':
    case 'unlisted-file':
      return false;
  }
}

export function linksToMissingPage(
  destination: MarkdownLinkDestination,
  cache: PageListCacheSnapshot | null,
): boolean {
  if (destination.kind !== 'unlisted-page') return false;
  const index = cache?.documentIndex;
  if (index?.authoritative !== true) return false;
  return destination.path === null || index.docNameAt(destination.path) === undefined;
}

export function markdownLinkAddress(
  destination: Exclude<MarkdownLinkDestination, { kind: 'external' | 'section' }>,
  cache: PageListCacheSnapshot | null,
): string | null {
  switch (destination.kind) {
    case 'page':
      return hrefOfRoute(toMarkdownTargetHashHref(destination, cache));
    case 'unlisted-page':
      return destination.path === null
        ? null
        : routeHref(
            hashFromDocPath(
              destination.path,
              destination.anchor === null ? null : decodeHrefAnchor(destination.anchor),
            ),
          );
    case 'file':
      return routeHref(hashFromAssetPath(destination.file.brainRelPath));
    case 'unlisted-file':
      return routeHref(hashFromAssetPath(destination.brainRelPath));
  }
}
