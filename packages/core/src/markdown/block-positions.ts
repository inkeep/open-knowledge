import type { Definition, Image, Link } from 'mdast';
import { fromMarkdown, type Handle } from 'mdast-util-from-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { unified } from 'unified';
import { splitDocumentHeadBom } from './doc-edge-blank-runs.ts';
import { visitMdastNodes } from './mdast-visit.ts';

const syntax = unified()
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: false })
  .freeze()
  .data();

export function markdownSourcePositions(source: string) {
  const { source: body, hadBom } = splitDocumentHeadBom(source);
  const shift = Number(hadBom);
  const destinations: { node: Link | Image | Definition; start: number; end: number }[] = [];
  const destination: Handle = function (token) {
    const node = this.stack.at(-1);
    if (node?.type === 'image' || node?.type === 'link' || node?.type === 'definition') {
      destinations.push({ node, start: token.start.offset + shift, end: token.end.offset + shift });
    }
  };
  const tree = fromMarkdown(body, {
    extensions: syntax.micromarkExtensions,
    mdastExtensions: [
      ...(syntax.fromMarkdownExtensions ?? []),
      { exit: { resourceDestination: destination, definitionDestination: destination } },
    ],
  });
  const codeRanges: { start: number; end: number }[] = [];
  const textRanges: { start: number; end: number }[] = [];
  let hasTable = false;
  visitMdastNodes(tree, (node) => {
    if (node.type === 'table') hasTable = true;
    if (hadBom && node.position) {
      for (const point of [node.position.start, node.position.end]) {
        if (point.offset !== undefined) point.offset++;
        if (point.line === 1) point.column++;
      }
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (
      node.type === 'code' ||
      node.type === 'inlineCode' ||
      node.type === 'math' ||
      node.type === 'inlineMath'
    )
      codeRanges.push({ start, end });
    if (node.type === 'text' && node.value.includes('](')) textRanges.push({ start, end });
  });
  const starts: number[] = [];
  for (const block of tree.children) {
    for (const node of block.type === 'list' ? block.children : [block]) {
      const offset = node.position?.start.offset;
      if (offset !== undefined) starts.push(offset);
    }
  }
  return { codeRanges, starts, destinations, textRanges, hasTable };
}
