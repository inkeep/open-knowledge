import { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import type { NodeViewProps } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeViewWrapper, useEditorState } from '@tiptap/react';
import { BareImg } from '../components/Image';
import { getEditorPath } from './doc-context.ts';

function findImageReferenceDefinition(
  doc: ProseMirrorNode,
  identifier: string,
): ProseMirrorNode | undefined {
  const normalizedIdentifier = normalizeReferenceLabel(identifier);
  let definition: ProseMirrorNode | undefined;

  doc.descendants((candidate) => {
    if (definition !== undefined) return false;
    if (candidate.type.name !== 'linkRefDef') return;
    const label = candidate.attrs.label;
    if (
      typeof label === 'string' &&
      typeof candidate.attrs.href === 'string' &&
      normalizeReferenceLabel(label) === normalizedIdentifier
    ) {
      definition = candidate;
    }
  });

  return definition;
}

export function resolveImageReferenceHref(
  doc: ProseMirrorNode,
  identifier: string,
): string | undefined {
  const href = findImageReferenceDefinition(doc, identifier)?.attrs.href;
  return typeof href === 'string' ? href : undefined;
}

export function resolveImageReference(
  doc: ProseMirrorNode,
  identifier: string,
): { href: string | undefined; title: string } {
  const definition = findImageReferenceDefinition(doc, identifier);
  const href = definition?.attrs.href;
  const title = definition?.attrs.title;
  return {
    href: typeof href === 'string' ? href : undefined,
    title: typeof title === 'string' ? title : '',
  };
}

export interface ImageReferenceLeafProps {
  src?: string;
  alt: string;
  title?: string;
  caption?: string;
}

export function ImageReferenceLeaf({ src, alt, title, caption }: ImageReferenceLeafProps) {
  return <BareImg src={src} alt={alt} title={title} caption={caption} />;
}

export function ImageReferenceView({ node, editor, extension }: NodeViewProps) {
  const rawIdentifier = node.attrs.identifier;
  const identifier = typeof rawIdentifier === 'string' ? rawIdentifier : '';
  const rawAlt = node.attrs.alt;
  const rawLabel = node.attrs.label;
  const { href, title } = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) =>
      resolveImageReference(currentEditor.state.doc, identifier),
  });
  const authoredAlt = typeof rawAlt === 'string' ? rawAlt : '';
  const alt = authoredAlt || (typeof rawLabel === 'string' ? rawLabel : '');
  const configuredPath = (extension.options as { documentPath?: unknown }).documentPath;
  const sourceDocumentPath =
    typeof configuredPath === 'string' && configuredPath
      ? configuredPath
      : (getEditorPath(editor) ?? undefined);
  const src =
    href === undefined ? undefined : normalizeDocRelativeAssetUrl(href, sourceDocumentPath);

  return (
    <NodeViewWrapper
      as="span"
      data-image-reference-view
      data-clipboard-inline-leaf="imageReference"
    >
      <ImageReferenceLeaf
        src={src}
        alt={alt}
        title={title || undefined}
        caption={authoredAlt || title}
      />
    </NodeViewWrapper>
  );
}
