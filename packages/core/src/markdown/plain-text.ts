import type { Nodes } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remend from 'remend';
import { unified } from 'unified';
import { remarkUserMention } from './user-mention-micromark.ts';
import { remarkWikiLink } from './wiki-link-micromark.ts';

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkWikiLink).use(remarkUserMention);

const CHILD_SEPARATORS: Partial<Record<Nodes['type'], string>> = {
  paragraph: '',
  heading: '',
  tableCell: '',
  emphasis: '',
  strong: '',
  delete: '',
  link: '',
  linkReference: '',
  tableRow: ' | ',
};

function plainText(node: Nodes, resolveMentionName?: (userId: string) => string): string {
  if (node.type === 'userMention') return resolveMentionName?.(node.userId) ?? `<@${node.userId}>`;
  if (node.type === 'break') return '\n';
  if (node.type === 'html') return htmlText(node.value);
  if (node.type === 'wikiLinkEmbed') return '';
  if (node.type === 'image') return node.alt ?? '';
  if ('value' in node) return node.value;
  if (!('children' in node)) return '';
  return node.children
    .map((child) => plainText(child, resolveMentionName))
    .join(CHILD_SEPARATORS[node.type] ?? '\n');
}

function htmlText(html: string): string {
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/<\/?[A-Za-z][^>]*>/g, '');
}

export function markdownToPlainText(
  markdown: string,
  resolveMentionName?: (userId: string) => string,
): string {
  try {
    return plainText(parser.parse(remend(markdown, { katex: false })), resolveMentionName)
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .join('\n');
  } catch (err: unknown) {
    console.warn('[markdown-plain-text] markdown parse failed, falling back to raw text', err);
    return markdown;
  }
}
