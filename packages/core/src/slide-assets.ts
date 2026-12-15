import type { Nodes } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

export const SLIDE_ASSET_LIMITS = {
  count: 32,
  bytes: 10_000_000,
  totalBytes: 20_000_000,
} as const;

export const SLIDE_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'] as const;

export const SLIDE_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
] as const;

export interface SlideImageReference {
  href: string;
  alt: string | null;
  title: string | null;
  start: number;
  end: number;
}

const parser = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml'])
  .use(remarkGfm)
  .use(remarkMath);

export class SlideImageReferenceError extends Error {}

export function slideImageReferences(content: string): SlideImageReference[] {
  const tree = parser.parse(content);
  const definitions = new Map<string, { href: string; title: string | null }>();
  const images: SlideImageReference[] = [];
  const visit = (node: Nodes, callback: (node: Nodes) => void) => {
    callback(node);
    if ('children' in node) for (const child of node.children) visit(child, callback);
  };
  visit(tree, (node) => {
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, { href: node.url, title: node.title ?? null });
  });
  visit(tree, (node) => {
    if (node.type !== 'image' && node.type !== 'imageReference') return;
    const definition =
      node.type === 'imageReference' ? definitions.get(node.identifier) : undefined;
    const href = node.type === 'image' ? node.url : definition?.href;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (href === undefined || start === undefined || end === undefined)
      throw new SlideImageReferenceError('Slide image reference is unavailable');
    images.push({
      href,
      start,
      end,
      alt: node.alt ?? null,
      title: node.type === 'image' ? (node.title ?? null) : (definition?.title ?? null),
    });
  });
  return images;
}
