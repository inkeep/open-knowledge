import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import { isRelativeUrl } from '@inkeep/openknowledge-core/markdown/safe-url';
import { mapSrcsetUrls } from '@inkeep/openknowledge-core/utils/asset-href';
import { htmlAttributeUrl } from '@inkeep/openknowledge-core/utils/link-targets';
import type { ListingAuthority } from '../listed-file-targets.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import {
  effectiveWikiEmbedSrc,
  listedWikiEmbedSize,
  type TrackedFileListing,
  WIKI_EMBED_COMPONENTS,
} from '../wiki-embed-target.ts';
import { wikiEmbedFileTargetState } from '../wiki-file-target-state.ts';

export const DOC_RELATIVE_SRC_COMPONENTS = new Set([
  'img',
  'CommonMarkImage',
  'video',
  'audio',
  'Pdf',
  'File',
  'Excalidraw',
]);

function pageRelativePosterUrl(poster: string, sourceDocumentPath: string): string {
  const url = htmlAttributeUrl(poster);
  if (url.startsWith('/') || !isRelativeUrl(url)) return url;
  const suffixAt = url.search(/[?#]/);
  const path = suffixAt === -1 ? url : url.slice(0, suffixAt);
  if (path === '') return url;
  const segments = mediaSrcOfAssetPath(sourceDocumentPath).slice(1).split('/').slice(0, -1);
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.pop() === undefined) return url;
  }
  if (segments.length === 0) return url;
  return `/${segments.join('/')}${suffixAt === -1 ? '' : url.slice(suffixAt)}`;
}

export function normalizeDocRelativeMediaRenderProps(
  descriptorName: string,
  renderProps: Record<string, unknown>,
  sourceDocumentPath: string | null | undefined,
): Record<string, unknown> {
  if (!DOC_RELATIVE_SRC_COMPONENTS.has(descriptorName)) return renderProps;
  if (!sourceDocumentPath) return renderProps;

  const { src, srcset, poster } = renderProps;
  const normalizedSrc =
    typeof src === 'string' ? normalizeDocRelativeAssetUrl(src, sourceDocumentPath) : src;
  const normalizedSrcset =
    typeof srcset === 'string' ? normalizeDocRelativeSrcset(srcset, sourceDocumentPath) : srcset;
  const normalizedPoster =
    typeof poster === 'string' ? pageRelativePosterUrl(poster, sourceDocumentPath) : poster;
  if (normalizedSrc === src && normalizedSrcset === srcset && normalizedPoster === poster) {
    return renderProps;
  }

  return {
    ...renderProps,
    src: normalizedSrc,
    srcset: normalizedSrcset,
    ...(poster === undefined ? {} : { poster: normalizedPoster }),
  };
}

export function normalizeDocRelativeSrcset(srcset: string, sourceDocumentPath: string): string {
  return mapSrcsetUrls(srcset, (url) => normalizeDocRelativeAssetUrl(url, sourceDocumentPath));
}

export type WikiEmbedListing = (TrackedFileListing & ListingAuthority) | null;
export const WIKI_EMBED_IMAGE_RENDER_SOURCE = Symbol('wiki embed image');

function withoutAuthoredTargetState(props: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(props, 'targetState')) return props;
  return Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'targetState'));
}

export function resolveWikiEmbedRenderProps(
  descriptorName: string,
  renderProps: Record<string, unknown>,
  storedProps: Record<string, unknown>,
  sourceDocumentPath: string | null | undefined,
  listing: WikiEmbedListing,
): Record<string, unknown> {
  const authored = withoutAuthoredTargetState(renderProps);
  if (!WIKI_EMBED_COMPONENTS.has(descriptorName)) return authored;
  const src = effectiveWikiEmbedSrc(descriptorName, storedProps, sourceDocumentPath ?? '', listing);
  if (descriptorName === 'WikiEmbedImage')
    return { ...authored, src, imageRenderSource: WIKI_EMBED_IMAGE_RENDER_SOURCE };
  const listedSize =
    descriptorName === 'WikiEmbedFile' && authored.size === undefined
      ? listedWikiEmbedSize(src, listing)
      : undefined;
  const targetState = wikiEmbedFileTargetState(descriptorName, storedProps, src, listing);
  if (targetState !== undefined) return { ...authored, src, targetState };
  if (listedSize !== undefined) return { ...authored, src, size: listedSize };
  return src === authored.src ? authored : { ...authored, src };
}
