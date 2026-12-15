import type { Definition, ImageReference, LinkReference } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { unified } from 'unified';
import { visitMdastNodes } from './mdast-visit.ts';
import { remarkWikiLink } from './wiki-link-micromark.ts';

const referenceSyntax = unified()
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkWikiLink)
  .freeze()
  .data();

export function parseMarkdownReferences(source: string) {
  const definitions: {
    node: Definition;
    start: number;
    end: number;
    row: number;
    column: number;
  }[] = [];
  const uses: (LinkReference | ImageReference)[] = [];
  const tree = fromMarkdown(source, {
    extensions: [
      ...(referenceSyntax.micromarkExtensions ?? []),
      { disable: { null: ['htmlFlow'] } },
    ],
    mdastExtensions: [
      ...(referenceSyntax.fromMarkdownExtensions ?? []),
      {
        exit: {
          definitionDestination(token) {
            const node = this.stack.at(-1);
            if (node?.type === 'definition')
              definitions.push({
                node,
                start: token.start.offset,
                end: token.end.offset,
                row: token.start.line - 1,
                column: token.start.column - 1,
              });
          },
        },
      },
    ],
  });
  visitMdastNodes(tree, (node) => {
    if (node.type === 'linkReference' || node.type === 'imageReference') uses.push(node);
  });
  return { definitions, uses };
}
