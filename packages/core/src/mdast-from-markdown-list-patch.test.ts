import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Nodes, Root } from 'mdast';
import { describe, expect, test, vi } from 'vitest';

interface FromMarkdownModule {
  fromMarkdown: (value: string) => Root;
}

function packageRootOf(path: string): string {
  const dir = dirname(path);
  if (existsSync(join(dir, 'package.json'))) return dir;
  if (dirname(dir) === dir) throw new Error(`No package.json above ${path}`);
  return packageRootOf(dir);
}

const FROM_MARKDOWN_DIR = packageRootOf(
  createRequire(import.meta.url).resolve('mdast-util-from-markdown'),
);

const BUILDS = ['lib/index.js', 'dev/lib/index.js'] as const;

async function loadFromMarkdown(build: (typeof BUILDS)[number]) {
  const fromMarkdownModule = (await import(
    pathToFileURL(join(FROM_MARKDOWN_DIR, build)).href
  )) as FromMarkdownModule;
  return fromMarkdownModule.fromMarkdown;
}

type ListShape = [
  type: 'list' | 'listItem',
  spread: boolean | null | undefined,
  start?: number,
  end?: number,
];

function listShapes(node: Nodes): ListShape[] {
  const own: ListShape[] =
    node.type === 'list' || node.type === 'listItem'
      ? [[node.type, node.spread, node.position?.start.offset, node.position?.end.offset]]
      : [];
  const children: readonly Nodes[] = 'children' in node ? node.children : [];
  return [...own, ...children.flatMap(listShapes)];
}

const LIST_CASES: ReadonlyArray<[name: string, source: string, shapes: ListShape[]]> = [
  [
    'a tight list',
    '- a\n- b\n- c\n',
    [
      ['list', false, 0, 11],
      ['listItem', false, 0, 3],
      ['listItem', false, 4, 7],
      ['listItem', false, 8, 11],
    ],
  ],
  [
    'a blank line between items',
    '- a\n\n- b\n',
    [
      ['list', true, 0, 8],
      ['listItem', false, 0, 3],
      ['listItem', false, 5, 8],
    ],
  ],
  [
    'a blank line inside an item',
    '- a\n\n  b\n- c\n',
    [
      ['list', false, 0, 12],
      ['listItem', true, 0, 8],
      ['listItem', false, 9, 12],
    ],
  ],
  [
    'a blank line inside a nested list only',
    '- a\n  - b\n\n  - c\n- d\n',
    [
      ['list', false, 0, 20],
      ['listItem', false, 0, 16],
      ['list', true, 6, 16],
      ['listItem', false, 6, 9],
      ['listItem', false, 13, 16],
      ['listItem', false, 17, 20],
    ],
  ],
  [
    'a list in a blockquote',
    '> - a\n>\n> - b\n',
    [
      ['list', true, 2, 13],
      ['listItem', false, 2, 5],
      ['listItem', false, 10, 13],
    ],
  ],
  [
    'an ordered list with a gap',
    '1. a\n2. b\n\n3. c\n',
    [
      ['list', true, 0, 15],
      ['listItem', false, 0, 4],
      ['listItem', false, 5, 9],
      ['listItem', false, 11, 15],
    ],
  ],
  [
    'an empty first item',
    '-\n- b\n',
    [
      ['list', false, 0, 5],
      ['listItem', false, 0, 1],
      ['listItem', false, 2, 5],
    ],
  ],
  [
    'trailing blank lines before a paragraph',
    '- a\n- b\n\n\npara\n',
    [
      ['list', false, 0, 7],
      ['listItem', false, 0, 3],
      ['listItem', false, 4, 7],
    ],
  ],
  [
    'a fenced code block with a blank line inside an item',
    '- a\n\n  ```\n  x\n\n  y\n  ```\n- b\n',
    [
      ['list', false, 0, 29],
      ['listItem', true, 0, 25],
      ['listItem', false, 26, 29],
    ],
  ],
  [
    'a lazy continuation line',
    '- a\nlazy\n- b\n',
    [
      ['list', false, 0, 12],
      ['listItem', false, 0, 8],
      ['listItem', false, 9, 12],
    ],
  ],
];

function isListItemEvent(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const token: unknown = value[1];
  return (
    typeof token === 'object' && token !== null && 'type' in token && token.type === 'listItem'
  );
}

function listItemSpliceInserts(calls: ReadonlyArray<ReadonlyArray<unknown>>): number {
  return calls.flatMap((args) => args.slice(2)).filter(isListItemEvent).length;
}

describe.each(BUILDS)('the patched mdast-util-from-markdown list preparation in %s', (build) => {
  test.each(LIST_CASES)(
    '%s keeps its list items, spread and positions',
    async (_name, source, shapes) => {
      const fromMarkdown = await loadFromMarkdown(build);

      expect(listShapes(fromMarkdown(source))).toEqual(shapes);
    },
  );

  test('adds list items without splicing each one into the whole event list', async () => {
    const fromMarkdown = await loadFromMarkdown(build);
    const items = 500;
    const splice = vi.spyOn(Array.prototype, 'splice');
    let tree: Root;
    let spliceCalls: ReadonlyArray<ReadonlyArray<unknown>>;
    try {
      tree = fromMarkdown('- item\n'.repeat(items));
    } finally {
      spliceCalls = [...splice.mock.calls];
      splice.mockRestore();
    }

    expect(listShapes(tree).filter(([type]) => type === 'listItem')).toHaveLength(items);
    expect(listItemSpliceInserts(spliceCalls)).toBe(0);
  });
});
