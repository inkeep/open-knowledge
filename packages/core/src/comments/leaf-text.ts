import type { Node as PMNode } from '@tiptap/pm/model';

function attr(node: PMNode, name: string): string {
  const value = node.attrs[name];
  return typeof value === 'string' ? value : '';
}

function prop(node: PMNode, name: string): string {
  const props = node.attrs.props;
  if (props === null || typeof props !== 'object') return '';
  const value = (props as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : '';
}

const TEXT_BEARING_PROPS = [
  'children',
  'chart',
  'formula',
  'alt',
  'name',
  'alias',
  'target',
] as const;

const MEDIA_COMPONENTS = new Set(['img', 'video', 'audio', 'CommonMarkImage']);

const RENDERED_MEDIA_COMPONENTS = new Set([
  ...MEDIA_COMPONENTS,
  'WikiEmbedImage',
  'WikiEmbedVideo',
  'WikiEmbedAudio',
]);

function fileName(src: string): string {
  if (/^data:/i.test(src)) return '';
  const path = src.split(/[?#]/, 1)[0] ?? '';
  const last = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export type MediaLeafText = 'fileName' | 'markup';

export function isCommentMediaNode(node: PMNode): boolean {
  return (
    node.type.name === 'jsxComponent' && RENDERED_MEDIA_COMPONENTS.has(attr(node, 'componentName'))
  );
}

function componentText(node: PMNode, media: MediaLeafText): string {
  for (const name of TEXT_BEARING_PROPS) {
    const value = prop(node, name);
    if (value.length > 0) return value;
  }
  if (media === 'fileName' && MEDIA_COMPONENTS.has(attr(node, 'componentName'))) {
    const name = fileName(prop(node, 'src'));
    if (name.length > 0) return name;
  }
  return attr(node, 'sourceRaw');
}

export function commentLeafText(
  node: PMNode,
  { media = 'fileName' }: { media?: MediaLeafText } = {},
): string {
  switch (node.type.name) {
    case 'wikiLink':
      return attr(node, 'alias') || attr(node, 'target');
    case 'wikiLinkEmbed':
      return attr(node, 'target');
    case 'tag':
      return `#${attr(node, 'value')}`;
    case 'mathInline':
      return attr(node, 'formula');
    case 'image':
      return attr(node, 'alt') || (media === 'fileName' ? fileName(attr(node, 'src')) : '');
    case 'imageReference':
      return attr(node, 'alt');
    case 'footnoteReference':
      return attr(node, 'label') || attr(node, 'identifier');
    case 'jsxComponent':
    case 'jsxInline':
      return node.content.size === 0 ? componentText(node, media) : '';
    default:
      return '';
  }
}

export function commentRangesQuoteText(
  doc: PMNode,
  ranges: readonly { readonly from: number; readonly to: number }[],
): string {
  return ranges.map((range) => commentQuoteText(doc, range.from, range.to)).join('\n');
}

export function commentQuoteText(
  doc: PMNode,
  from: number,
  to: number,
  blockSeparator = '\n',
  { inlineOnly = false, media = 'fileName' }: { inlineOnly?: boolean; media?: MediaLeafText } = {},
): string {
  let text = '';
  let first = true;
  doc.nodesBetween(
    from,
    to,
    (node, pos) => {
      const nodeText = node.isText
        ? (node.text ?? '').slice(Math.max(from, pos) - pos, to - pos)
        : inlineOnly && node.isBlock
          ? ''
          : commentLeafText(node, { media });
      if (node.isBlock && (node.isTextblock || nodeText.length > 0) && blockSeparator) {
        if (first) first = false;
        else text += blockSeparator;
      }
      text += nodeText;
      return true;
    },
    0,
  );
  return text;
}
