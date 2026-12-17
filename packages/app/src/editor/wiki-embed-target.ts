import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { createWikiEmbedResolver } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { type ListedFileTargetSource, listedFileTargets } from './listed-file-targets.ts';

type WikiEmbedResolver = ReturnType<typeof createWikiEmbedResolver>;

export interface TrackedFileListing extends ListedFileTargetSource {
  readonly assetPaths?: ReadonlySet<string>;
  readonly assetSizes?: ReadonlyMap<string, number>;
}

export const WIKI_EMBED_COMPONENTS: ReadonlySet<unknown> = new Set([
  'WikiEmbedImage',
  'WikiEmbedVideo',
  'WikiEmbedAudio',
  'WikiEmbedFile',
]);

export function wikiEmbedPropsFor(target: string): Record<string, unknown> {
  return {
    target,
    src: `/${target}`,
    anchor: null,
    size: null,
    sourceTarget: null,
    sourceAnchor: null,
  };
}

const NO_FILES: ReadonlySet<string> = new Set();

const resolvers = new WeakMap<
  ReadonlySet<string>,
  WeakMap<ReadonlySet<string>, WikiEmbedResolver>
>();

function resolverFor(assetPaths: ReadonlySet<string>, filePaths: ReadonlySet<string>) {
  let byFiles = resolvers.get(assetPaths);
  if (byFiles === undefined) {
    byFiles = new WeakMap();
    resolvers.set(assetPaths, byFiles);
  }
  let resolver = byFiles.get(filePaths);
  if (resolver === undefined) {
    resolver = createWikiEmbedResolver([...assetPaths, ...filePaths]);
    byFiles.set(filePaths, resolver);
  }
  return resolver;
}

export function resolveUnresolvedWikiEmbedSrc(
  src: unknown,
  target: unknown,
  sourceDocumentPath: string,
  listing: TrackedFileListing | null,
): string | undefined {
  if (typeof target !== 'string' || listing === null) return undefined;
  const filePaths = listedFileTargets(listing);
  if (listing.assetPaths === undefined && filePaths === undefined) return undefined;
  if (src !== target) {
    if (typeof src !== 'string' || !src.startsWith('/') || src.startsWith('//')) return undefined;
    const path = src.slice(1);
    if (listing.assetPaths?.has(path) || filePaths?.has(path)) return undefined;
  }
  const resolved = resolverFor(listing.assetPaths ?? NO_FILES, filePaths ?? NO_FILES)(
    target,
    sourceDocumentPath,
  );
  return resolved === null ? undefined : `/${resolved}`;
}

export function resolveUnresolvedWikiEmbedHref(
  attrs: Record<string, unknown> | undefined,
  sourceDocumentPath: string,
  listing: TrackedFileListing | null,
): string | undefined {
  if (attrs?.sourceForm !== 'wikiembed') return undefined;
  return resolveUnresolvedWikiEmbedSrc(attrs.href, attrs.target, sourceDocumentPath, listing);
}

export function effectiveWikiEmbedSrc(
  componentName: unknown,
  props: Record<string, unknown>,
  sourceDocumentPath: string,
  listing: TrackedFileListing | null,
): unknown {
  if (!WIKI_EMBED_COMPONENTS.has(componentName)) return props.src;
  return (
    resolveUnresolvedWikiEmbedSrc(props.src, props.target, sourceDocumentPath, listing) ?? props.src
  );
}

export function listedWikiEmbedSize(
  effectiveSrc: unknown,
  listing: TrackedFileListing | null,
): string | undefined {
  if (typeof effectiveSrc !== 'string' || listing?.assetSizes === undefined) return undefined;
  const path = resolveAssetBrainPath(effectiveSrc, '', { literal: true });
  const bytes = path === null ? undefined : listing.assetSizes.get(path);
  return bytes === undefined ? undefined : formatFileSize(bytes);
}
