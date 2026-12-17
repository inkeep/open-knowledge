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
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string> | undefined,
  filePaths: ReadonlySet<string> | undefined,
  options: { literal: boolean },
): string | null {
  const brainRelPath = resolveAssetBrainPath(href, sourceDocumentPath, {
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
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string> | undefined,
  filePaths: ReadonlySet<string> | undefined,
  options: { literal: boolean },
): boolean {
  return resolveAssetHrefPath(href, sourceDocumentPath, assetPaths, filePaths, options) !== null;
}

export function resolveDocumentForFileHref(
  href: string,
  sourceDocumentPath: string,
  pages: ReadonlySet<string>,
  options: { literal: boolean },
): string | undefined {
  const brainRelPath = resolveAssetBrainPath(href, sourceDocumentPath, {
    literal: options.literal,
  });
  return brainRelPath === null ? undefined : resolveName(pages, brainRelPath);
}

export type LinkedFile =
  | { kind: 'file'; path: string }
  | { kind: 'document'; documentPath: string };

export function resolveLinkedFile(
  href: string,
  sourceDocumentPath: string,
  cache: PageListCacheSnapshot,
  options: { literal: boolean },
): LinkedFile | null {
  if (cache.assetPaths === undefined && cache.filePaths === undefined) {
    const path = resolveAssetBrainPath(href, sourceDocumentPath, options);
    return path === null ? null : { kind: 'file', path };
  }
  const path = resolveAssetHrefPath(
    href,
    sourceDocumentPath,
    cache.assetPaths,
    cache.filePaths,
    options,
  );
  if (path !== null) return { kind: 'file', path };
  const documentPath = resolveDocumentForFileHref(href, sourceDocumentPath, cache.pages, options);
  return documentPath === undefined ? null : { kind: 'document', documentPath };
}

export function computeLinkResolutionState(
  href: string,
  sourceDocumentPath: string,
  cache: PageListCacheSnapshot | null,
): LinkResolutionState {
  const target = classifyMarkdownHref(href, sourceDocumentPath);
  if (!target) return 'unresolved';
  if (target.kind === 'external') return 'external';
  if (target.kind === 'anchor') return 'anchor';

  if (cache === null) return 'loading';

  if (target.kind === 'asset') {
    if (cache.assetPaths === undefined && cache.filePaths === undefined) return 'asset';
    const linked = resolveLinkedFile(target.url, sourceDocumentPath, cache, {
      literal: target.literal,
    });
    if (linked === null) return 'unresolved';
    return linked.kind === 'file' ? 'asset' : 'resolved';
  }

  const intent = resolveLinkTargetIntent(target.documentPath, {
    pages: cache.pages,
    folderPaths: cache.folderPaths,
  });
  if (intent.kind !== 'create') return intent.displayState;

  if (
    isResolvedAssetHref(href, sourceDocumentPath, cache.assetPaths, cache.filePaths, {
      literal: false,
    })
  ) {
    return 'asset';
  }
  return 'unresolved';
}

export function computeLinkResolutionAttrs(
  markInfo: MarkInfo,
  cache: PageListCacheSnapshot | null,
  sourceDocumentPath: string,
): Record<string, string> | null {
  const href = markInfo.attrs?.href;
  if (typeof href !== 'string' || href.length === 0) return null;
  const state = computeLinkResolutionState(
    resolveUnresolvedWikiEmbedHref(markInfo.attrs, sourceDocumentPath, cache) ?? href,
    sourceDocumentPath,
    cache,
  );
  if (state === 'unresolved' && !isLinkValidationVisible()) return null;
  return { 'data-resolution-state': state };
}

export function makeLinkResolutionAttrsComputer(
  sourceDocumentPath: string,
): (markInfo: MarkInfo, cache: PageListCacheSnapshot | null) => Record<string, string> | null {
  return (markInfo, cache) => computeLinkResolutionAttrs(markInfo, cache, sourceDocumentPath);
}
