import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { assetPathOfSrc } from './components/asset-upload-view';
import { normalizeDocRelativeMediaRenderProps } from './extensions/media-render-props.ts';
import { getPageListCache } from './page-list-cache.ts';
import { getDescriptor } from './registry/index.ts';
import { effectiveWikiEmbedSrc, WIKI_EMBED_COMPONENTS } from './wiki-embed-target.ts';

function docRelativeAssetPath(src: unknown, sourceDocumentPath: string | undefined): string | null {
  if (typeof src !== 'string' || src === '') return null;
  return assetPathOfSrc(normalizeDocRelativeAssetUrl(src, sourceDocumentPath));
}

function renderedAssetPath(value: unknown): string | null {
  return typeof value === 'string' ? assetPathOfSrc(value) : null;
}

function renderedMediaOf(
  node: ProseMirrorNode,
  sourceDocumentPath: string | undefined,
): { readonly src: unknown; readonly poster: unknown } {
  const props = (node.attrs.props as Record<string, unknown> | null | undefined) ?? {};
  const descriptor = getDescriptor(String(node.attrs.componentName ?? ''));
  const rendered = normalizeDocRelativeMediaRenderProps(
    descriptor.name,
    {
      ...props,
      src: effectiveWikiEmbedSrc(
        node.attrs.componentName,
        props,
        sourceDocumentPath ?? '',
        getPageListCache(),
      ),
    },
    sourceDocumentPath,
  );
  const showsPoster = descriptor.props.some((prop) => prop.name === 'poster');
  return { src: rendered.src, poster: showsPoster ? rendered.poster : undefined };
}

export function assetPathOfNode(
  node: ProseMirrorNode,
  sourceDocumentPath: string | undefined,
): string | null {
  switch (node.type.name) {
    case 'image':
      return docRelativeAssetPath(node.attrs.src, sourceDocumentPath);
    case 'jsxComponent':
    case 'jsxInline':
      return renderedAssetPath(renderedMediaOf(node, sourceDocumentPath).src);
    case 'wikiLinkEmbed':
      return assetPathOfSrc(
        node.attrs.resolvedSrc != null
          ? String(node.attrs.resolvedSrc)
          : String(node.attrs.target ?? ''),
      );
    default:
      return null;
  }
}

function pageRelativeWikiTarget(
  target: unknown,
  sourceDocumentPath: string | undefined,
): string | null {
  if (typeof target !== 'string' || target === '') return null;
  return resolveAssetBrainPath(target, sourceDocumentPath ?? '', { literal: true });
}

function wikiTargetOf(node: ProseMirrorNode): unknown {
  switch (node.type.name) {
    case 'wikiLink':
    case 'wikiLinkEmbed':
      return node.attrs.target;
    case 'jsxComponent':
    case 'jsxInline':
      return WIKI_EMBED_COMPONENTS.has(node.attrs.componentName)
        ? (node.attrs.props as Record<string, unknown> | null | undefined)?.src
        : null;
    default:
      return null;
  }
}

export function assetPathsReferencedBy(
  node: ProseMirrorNode,
  sourceDocumentPath: string | undefined,
): string[] {
  const paths: string[] = [];
  const add = (path: string | null): void => {
    if (path !== null) paths.push(path);
  };
  if (node.type.name === 'jsxComponent' || node.type.name === 'jsxInline') {
    const media = renderedMediaOf(node, sourceDocumentPath);
    add(renderedAssetPath(media.src));
    add(renderedAssetPath(media.poster));
  } else {
    add(assetPathOfNode(node, sourceDocumentPath));
  }
  const wikiTarget = wikiTargetOf(node);
  if (node.type.name === 'wikiLink' && typeof wikiTarget === 'string')
    add(assetPathOfSrc(wikiTarget));
  add(pageRelativeWikiTarget(wikiTarget, sourceDocumentPath));
  for (const mark of node.marks) {
    if (mark.type.name === 'link') add(docRelativeAssetPath(mark.attrs.href, sourceDocumentPath));
  }
  return paths;
}
