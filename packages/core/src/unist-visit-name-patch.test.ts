import type { Nodes, Root } from 'mdast';
import { visit } from 'unist-util-visit';
import { describe, expect, test, vi } from 'vitest';

function paragraphs(count: number): Root {
  return {
    type: 'root',
    children: Array.from({ length: count }, (_, index) => ({
      type: 'paragraph',
      children: [
        { type: 'text', value: `before ${index} ` },
        { type: 'emphasis', children: [{ type: 'text', value: `inside ${index}` }] },
      ],
    })),
  };
}

function nameDefinitions(calls: ReadonlyArray<ReadonlyArray<unknown>>): number {
  return calls.filter(([target, key]) => typeof target === 'function' && key === 'name').length;
}

describe('the patched unist-util-visit-parents walk', () => {
  test('visits every node in document order without renaming its visitor per node', () => {
    const tree = paragraphs(200);
    const visited: string[] = [];
    const defineProperty = vi.spyOn(Object, 'defineProperty');
    let defineCalls: ReadonlyArray<ReadonlyArray<unknown>>;
    try {
      visit(tree, (node: Nodes) => {
        visited.push(node.type);
      });
    } finally {
      defineCalls = [...defineProperty.mock.calls];
      defineProperty.mockRestore();
    }

    expect(visited).toHaveLength(1 + 200 * 4);
    expect(visited.slice(0, 6)).toEqual([
      'root',
      'paragraph',
      'text',
      'emphasis',
      'text',
      'paragraph',
    ]);
    expect(nameDefinitions(defineCalls)).toBe(0);
  });
});
