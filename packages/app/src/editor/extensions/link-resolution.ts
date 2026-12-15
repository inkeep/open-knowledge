import {
  classifyMarkdownHref,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { resolveLinkTargetIntent } from '../../components/link-target-intent';
import { isLinkValidationVisible } from '../link-validation-policy';
import type { PageListCacheSnapshot } from '../page-list-cache';
import { resolveUnresolvedWikiEmbedHref } from '../wiki-embed-target';
import type { MarkInfo } from './mark-identity';

type LinkResolutionState =
  | 'loading'
  | 'external'
  | 'anchor'
  | 'resolved'
  | 'folder'
  | 'unresolved'
  | 'asset';

export function resolveAssetHrefPath(
  href: string,
  sourceDocName: string,
  assetPaths: ReadonlySet<string> | undefined,
  filePaths: ReadonlySet<string> | undefined,
  options: { literal: boolean },
): string | null {
  const brainRelPath = resolveAssetBrainPath(href, sourceDocName, {
    literal: options.literal,
  });
  if (brainRelPath === null) return null;
  return (
    (assetPaths && resolveName(assetPaths, brainRelPath)) ??
    (filePaths && resolveName(filePaths, brainRelPath)) ??
    null
  );
}

export function isResolvedAssetHref(
  href: string,
  sourceDocName: string,
  assetPaths: ReadonlySet<string> | undefined,
  filePaths: ReadonlySet<string> | undefined,
  options: { literal: boolean },
): boolean {
  return resolveAssetHrefPath(href, sourceDocName, assetPaths, filePaths, options) !== null;
}

export function resolveDocumentForFileHref(
  href: string,
  sourceDocName: string,
  pages: ReadonlySet<string>,
  options: { literal: boolean },
): string | undefined {
  const brainRelPath = resolveAssetBrainPath(href, sourceDocName, {
    literal: options.literal,
  });
  return brainRelPath === null ? undefined : resolveName(pages, brainRelPath);
}

export type LinkedFile = { kind: 'file'; path: string } | { kind: 'document'; docName: string };

export function resolveLinkedFile(
  href: string,
  sourceDocName: string,
  cache: PageListCacheSnapshot,
  options: { literal: boolean },
): LinkedFile | null {
  if (cache.assetPaths === undefined && cache.filePaths === undefined) {
    const path = resolveAssetBrainPath(href, sourceDocName, options);
    return path === null ? null : { kind: 'file', path };
  }
  const path = resolveAssetHrefPath(
    href,
    sourceDocName,
    cache.assetPaths,
    cache.filePaths,
    options,
  );
  if (path !== null) return { kind: 'file', path };
  const docName = resolveDocumentForFileHref(href, sourceDocName, cache.pages, options);
  return docName === undefined ? null : { kind: 'document', docName };
}

export function computeLinkResolutionState(
  href: string,
  sourceDocName: string,
  cache: PageListCacheSnapshot | null,
): LinkResolutionState {
  const target = classifyMarkdownHref(href, sourceDocName);
  if (!target) return 'unresolved';
  if (target.kind === 'external') return 'external';
  if (target.kind === 'anchor') return 'anchor';

  if (cache === null) return 'loading';

  if (target.kind === 'asset') {
    if (cache.assetPaths === undefined && cache.filePaths === undefined) return 'asset';
    const linked = resolveLinkedFile(target.url, sourceDocName, cache, { literal: target.literal });
    if (linked === null) return 'unresolved';
    return linked.kind === 'file' ? 'asset' : 'resolved';
  }

  const intent = resolveLinkTargetIntent(target.docName, {
    pages: cache.pages,
    folderPaths: cache.folderPaths,
  });
  if (intent.kind !== 'create') return intent.displayState;

  if (
    isResolvedAssetHref(href, sourceDocName, cache.assetPaths, cache.filePaths, { literal: false })
  ) {
    return 'asset';
  }
  return 'unresolved';
}

export function computeLinkResolutionAttrs(
  markInfo: MarkInfo,
  cache: PageListCacheSnapshot | null,
  sourceDocName: string,
): Record<string, string> | null {
  const href = markInfo.attrs?.href;
  if (typeof href !== 'string' || href.length === 0) return null;
  const state = computeLinkResolutionState(
    resolveUnresolvedWikiEmbedHref(markInfo.attrs, sourceDocName, cache) ?? href,
    sourceDocName,
    cache,
  );
  if (state === 'unresolved' && !isLinkValidationVisible()) return null;
  return { 'data-resolution-state': state };
}

export function makeLinkResolutionAttrsComputer(
  sourceDocName: string,
): (markInfo: MarkInfo, cache: PageListCacheSnapshot | null) => Record<string, string> | null {
  return (markInfo, cache) => computeLinkResolutionAttrs(markInfo, cache, sourceDocName);
}
