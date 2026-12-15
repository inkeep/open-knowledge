import type { MdxJsxAttribute, MdxJsxExpressionAttribute } from '@inkeep/openknowledge-core';
import { createWikiEmbedResolver } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { localBrainPath } from './asset-reference-paths.ts';
import { structureMdManager } from './md-manager.ts';

const assetEmbedComponents = new Set([
  'CommonMarkImage',
  'WikiEmbedImage',
  'WikiEmbedVideo',
  'WikiEmbedAudio',
  'WikiEmbedFile',
  'img',
  'video',
  'audio',
  'Pdf',
  'File',
]);

function literalSource(node: JSONContent, component: string, name = 'src'): string | undefined {
  const attributes = node.attrs?.attributes as
    | readonly (MdxJsxAttribute | MdxJsxExpressionAttribute)[]
    | undefined;
  if (attributes === undefined) return undefined;
  if (name === 'src' && attributes.length === 0 && component.startsWith('WikiEmbed')) {
    const src: unknown = node.attrs?.props?.src;
    return typeof src === 'string' ? src : undefined;
  }
  if (attributes.some((attribute) => attribute?.type !== 'mdxJsxAttribute')) return undefined;
  const sources = attributes.filter(
    (attribute): attribute is MdxJsxAttribute =>
      attribute.type === 'mdxJsxAttribute' && attribute.name === name,
  );
  if (sources.length !== 1) return undefined;
  const value: unknown = sources[0]?.value;
  if (typeof value === 'string') return value;
  if (
    value &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'mdxJsxAttributeValueExpression' &&
    'value' in value &&
    typeof value.value === 'string'
  ) {
    try {
      const literal: unknown = JSON.parse(value.value);
      return typeof literal === 'string' ? literal : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function documentEmbeddedMedia(
  source: string,
  documentName: string,
  filePaths: Iterable<string>,
): {
  readonly paths: ReadonlySet<string>;
  readonly references: ReadonlyMap<string, string | null>;
} {
  const paths = new Set<string>();
  const references = new Map<string, string | null>();
  const resolveWiki = createWikiEmbedResolver(filePaths);
  const add = (reference: string, path: string | null): void => {
    if (path === null) return;
    paths.add(path);
    const previous = references.get(reference);
    references.set(reference, previous === undefined || previous === path ? path : null);
  };
  const visit = (node: JSONContent): void => {
    if (['commentBlock', 'codeBlock', 'rawMdxFallback'].includes(node.type ?? '')) return;
    if (node.type === 'image' && typeof node.attrs?.src === 'string')
      add(node.attrs.src, localBrainPath(documentName, node.attrs.src, false));
    if (node.type === 'jsxComponent' || node.type === 'jsxInline') {
      const component = node.attrs?.componentName;
      if (typeof component === 'string' && assetEmbedComponents.has(component)) {
        if (component === 'video' || component === 'WikiEmbedVideo') {
          const poster = literalSource(node, component, 'poster');
          if (poster !== undefined) add(poster, localBrainPath(documentName, poster, false));
        }
        const src = literalSource(node, component);
        if (src !== undefined)
          add(
            src,
            component.startsWith('WikiEmbed') && !src.startsWith('/')
              ? resolveWiki(src, documentName)
              : localBrainPath(documentName, src, false),
          );
      }
    }
    if (node.type === 'wikiLinkEmbed' && typeof node.attrs?.target === 'string')
      add(node.attrs.target, resolveWiki(node.attrs.target, documentName));
    for (const mark of node.marks ?? [])
      if (
        mark.type === 'link' &&
        mark.attrs?.sourceForm === 'wikiembed' &&
        typeof mark.attrs.target === 'string'
      )
        add(mark.attrs.target, resolveWiki(mark.attrs.target, documentName));
    for (const child of node.content ?? []) visit(child);
  };
  visit(structureMdManager.parseWithFallback(source));
  return { paths, references };
}
