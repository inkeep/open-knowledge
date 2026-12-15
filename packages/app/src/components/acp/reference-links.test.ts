import { describe, expect, test } from 'vitest';
import { remarkReferenceLinks } from './reference-links';

interface Node {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: Node[];
}

function linkify(value: string): Node[] {
  const tree: Node = {
    type: 'root',
    children: [{ type: 'paragraph', children: [{ type: 'text', value }] }],
  };
  remarkReferenceLinks()(tree);
  return tree.children?.[0]?.children ?? [];
}

const links = (nodes: Node[]) =>
  nodes.filter((n) => n.type === 'link').map((n) => [n.children?.[0]?.value, n.url]);

describe('reference links', () => {
  test('a qualified GitHub reference links to its issue or pull request', () => {
    const nodes = linkify('Merged inkeep/agents-private#4971, see inkeep/agents#12.');
    expect(links(nodes)).toEqual([
      ['inkeep/agents-private#4971', 'https://github.com/inkeep/agents-private/issues/4971'],
      ['inkeep/agents#12', 'https://github.com/inkeep/agents/issues/12'],
    ]);
    expect(nodes.map((n) => (n.type === 'text' ? n.value : '·'))).toEqual([
      'Merged ',
      '·',
      ', see ',
      '·',
      '.',
    ]);
  });

  test('bare #N and file anchors stay plain text', () => {
    expect(links(linkify('Rule #4 and step #2'))).toEqual([]);
    expect(links(linkify('see src/foo.ts#L3'))).toEqual([]);
    expect(links(linkify('see packages/app/src/index.ts#12'))).toEqual([]);
  });

  test('a two-segment path ending in #N reads as owner/repo#N, since repository names can hold dots', () => {
    expect(links(linkify('see src/index.ts#12'))).toEqual([
      ['src/index.ts#12', 'https://github.com/src/index.ts/issues/12'],
    ]);
    expect(links(linkify('see inkeep/agents.js#12'))).toEqual([
      ['inkeep/agents.js#12', 'https://github.com/inkeep/agents.js/issues/12'],
    ]);
  });

  test('code and existing links are left alone', () => {
    const tree: Node = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'inlineCode', value: 'a/b#1' },
            {
              type: 'link',
              url: 'https://example.com',
              children: [{ type: 'text', value: 'a/b#2' }],
            },
            { type: 'emphasis', children: [{ type: 'text', value: 'a/b#3' }] },
          ],
        },
        { type: 'code', value: 'a/b#4' },
      ],
    };
    remarkReferenceLinks()(tree);
    const paragraph = tree.children?.[0]?.children ?? [];
    expect(paragraph[0]).toEqual({ type: 'inlineCode', value: 'a/b#1' });
    expect(paragraph[1]).toEqual({
      type: 'link',
      url: 'https://example.com',
      children: [{ type: 'text', value: 'a/b#2' }],
    });
    expect(paragraph[2]?.children?.[0]).toMatchObject({
      type: 'link',
      url: 'https://github.com/a/b/issues/3',
    });
    expect(tree.children?.[1]).toEqual({ type: 'code', value: 'a/b#4' });
  });
});
