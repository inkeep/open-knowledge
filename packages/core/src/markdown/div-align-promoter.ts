import type { Nodes, Paragraph, Parent, Root, Text } from 'mdast';
import type { MdxJsxFlowElement } from 'mdast-util-mdx';
import { findHtmlAttribute } from './html-attribute.ts';
import { visitMdastNodes } from './mdast-visit.ts';

const OPENER_HEAD_RE = /^<(div|center)/i;

const LEADING_WHITESPACE_RE = /^\s/;

const ALIGN_VALUES = new Set(['center', 'left', 'right', 'justify']);

function extractAlign(rawAttrs: string | undefined): string | null {
  if (!rawAttrs) return null;
  const align = findHtmlAttribute(rawAttrs, 'align')?.value?.toLowerCase();
  return align !== undefined && ALIGN_VALUES.has(align) ? align : null;
}

function isTextOnlyParagraph(node: Nodes): node is Paragraph {
  if (node.type !== 'paragraph') return false;
  const children = (node as Paragraph).children;
  return children.length === 1 && children[0].type === 'text';
}

function textValue(paragraph: Paragraph): string {
  return (paragraph.children[0] as Text).value ?? '';
}

interface OpenerInfo {
  tag: 'div' | 'center';
  align: string | null;
  sourceAttrs: string;
}

function openerInfo(node: Nodes): OpenerInfo | null {
  if (!isTextOnlyParagraph(node)) return null;
  const trimmed = textValue(node).trim();
  const head = OPENER_HEAD_RE.exec(trimmed);
  if (!head || !trimmed.endsWith('>')) return null;
  const between = trimmed.slice(head[0].length, -1);
  if (between.includes('>')) return null;
  if (between !== '' && !LEADING_WHITESPACE_RE.test(between)) return null;
  const tag = head[1].toLowerCase() as 'div' | 'center';
  const sourceAttrs = between.trimEnd() || between.slice(0, 1);
  const align = extractAlign(sourceAttrs) ?? (tag === 'center' ? 'center' : null);
  return { tag, align, sourceAttrs };
}

function findCloserIdx(children: Nodes[], startIdx: number, tag: string): number | null {
  const closerRe = new RegExp(String.raw`^\s*</${tag}>\s*$`, 'i');
  for (let j = startIdx + 1; j < children.length; j++) {
    const candidate = children[j];
    if (!isTextOnlyParagraph(candidate)) continue;
    const value = textValue(candidate);
    if (closerRe.test(value)) return j;
    const trimmed = value.trimStart().toLowerCase();
    if (
      trimmed.startsWith('<div') ||
      trimmed.startsWith('<center') ||
      trimmed.includes(`</${tag}>`)
    ) {
      return null;
    }
  }
  return null;
}

function promoteInParent(parent: Parent): void {
  const children = parent.children as Nodes[];
  let i = 0;
  while (i < children.length) {
    const info = openerInfo(children[i]);
    if (info !== null) {
      const closerIdx = findCloserIdx(children, i, info.tag);
      if (closerIdx !== null) {
        const opener = children[i];
        const closer = children[closerIdx];
        const body = children.slice(i + 1, closerIdx) as MdxJsxFlowElement['children'];
        const openerPos = opener.position;
        const closerPos = closer.position;
        const replacement: MdxJsxFlowElement = {
          type: 'mdxJsxFlowElement',
          name: 'HtmlAlignBlock',
          attributes: [
            ...(info.align !== null
              ? [{ type: 'mdxJsxAttribute' as const, name: 'align', value: info.align }]
              : []),
            { type: 'mdxJsxAttribute' as const, name: 'tag', value: info.tag },
            { type: 'mdxJsxAttribute' as const, name: 'sourceAttrs', value: info.sourceAttrs },
          ],
          children: body,
          position:
            openerPos && closerPos ? { start: openerPos.start, end: closerPos.end } : undefined,
        };
        (children as unknown[]).splice(i, closerIdx - i + 1, replacement);
        i++;
        continue;
      }
    }
    i++;
  }
}

export function divAlignPromoterPlugin() {
  return (tree: Root) => {
    visitMdastNodes(tree, (node) => {
      if ('children' in node && Array.isArray((node as Parent).children)) {
        promoteInParent(node as Parent);
      }
    });
  };
}
