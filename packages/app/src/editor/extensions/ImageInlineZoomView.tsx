import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import type { NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper } from '@tiptap/react';
import { BareImg } from '../components/Image';
import { getEditorPath } from './doc-context.ts';

export function ImageInlineZoomView({ node, editor }: NodeViewProps) {
  const rawSrc = node.attrs.src;
  const rawAlt = node.attrs.alt;
  const rawTitle = node.attrs.title;
  const sourceDocumentPath = editor ? (getEditorPath(editor) ?? undefined) : undefined;
  const src =
    typeof rawSrc === 'string'
      ? normalizeDocRelativeAssetUrl(rawSrc, sourceDocumentPath)
      : undefined;
  const alt = typeof rawAlt === 'string' ? rawAlt : '';
  const title = typeof rawTitle === 'string' ? rawTitle : undefined;
  return (
    <NodeViewWrapper as="span" data-image-inline-zoom data-clipboard-inline-leaf="image">
      <BareImg src={src} alt={alt} title={title} />
    </NodeViewWrapper>
  );
}
