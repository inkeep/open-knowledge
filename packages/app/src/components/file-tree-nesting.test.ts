import { describe, expect, test } from 'vitest';
import {
  nestedFileParents,
  nestedFileView,
  nestedRowStates,
  pinnedNestPagesFor,
  withNestPagesExpanded,
} from './file-tree-nesting';

function parentsOf(paths: readonly string[]): Record<string, string> {
  return Object.fromEntries(nestedFileParents(paths));
}

describe('which files a page holds', () => {
  test('a page holds the files beside it that share its name, whatever their kind', () => {
    expect(
      parentsOf([
        'architecture.md',
        'architecture.png',
        'budget.md',
        'budget.csv',
        'notes.mdx',
        'notes.json',
        'readme.md',
      ]),
    ).toEqual({
      'architecture.png': 'architecture.md',
      'budget.csv': 'budget.md',
      'notes.json': 'notes.mdx',
    });
  });

  test('only the final extension is dropped when matching a name', () => {
    expect(
      parentsOf(['architecture.md', 'architecture.min.js', 'architecture.png.zip', 'architecture']),
    ).toEqual({ architecture: 'architecture.md' });
  });

  test('a folder with the page name stays a separate row, and so do its contents', () => {
    expect(parentsOf(['roadmap/', 'roadmap.md', 'roadmap/roadmap.png', 'roadmap.png'])).toEqual({
      'roadmap.png': 'roadmap.md',
    });
  });

  test('files nest only under a page in their own folder', () => {
    expect(
      parentsOf(['architecture.md', 'docs/architecture.png', 'docs/plan.md', 'docs/plan.pdf']),
    ).toEqual({ 'docs/plan.pdf': 'docs/plan.md' });
  });

  test('names match exactly, so a different case is a different name', () => {
    expect(parentsOf(['architecture.md', 'Architecture.png', 'LOG.MD', 'LOG.txt'])).toEqual({
      'LOG.txt': 'LOG.MD',
    });
  });

  test('a page never nests under another page, and a shared name with two pages nests nothing', () => {
    expect(parentsOf(['a.md', 'a.mdx', 'a.png', 'b.md', 'b.md.png'])).toEqual({});
  });

  test('a file whose page is not listed stays where it is', () => {
    expect(parentsOf(['architecture.png', 'budget.csv'])).toEqual({});
  });
});

describe('what the tree shows for nested files', () => {
  const paths = ['docs/', 'architecture.md', 'architecture.png', 'architecture.pdf', 'z.txt'];

  test('a collapsed page hides the files it holds', () => {
    const view = nestedFileView(paths, new Set());

    expect(view.visiblePaths).toEqual(['docs/', 'architecture.md', 'z.txt']);
    expect(Object.fromEntries(view.children)).toEqual({
      'architecture.md': ['architecture.png', 'architecture.pdf'],
    });
  });

  test('an expanded page shows the files it holds', () => {
    const view = nestedFileView(paths, new Set(['architecture.md']));

    expect(view.visiblePaths).toEqual(paths);
  });

  test('the page of an open or uploading file stays expanded', () => {
    const parents = nestedFileParents([...paths, 'z.md', 'z.png']);
    const pinned = pinnedNestPagesFor(parents, ['architecture.pdf', 'z.png', 'docs/']);

    const view = nestedFileView(
      [...paths, 'z.md', 'z.png'],
      withNestPagesExpanded(new Set(), pinned),
      parents,
    );

    expect(pinned).toEqual(['architecture.md', 'z.md']);
    expect(view.hiddenPaths).toEqual([]);
  });
});

describe('how nested rows describe themselves to assistive technology', () => {
  const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

  test('a page and its siblings count each other, and the files it holds count among themselves', () => {
    const paths = [
      'docs/',
      'docs/plan.md',
      'docs/plan.pdf',
      'docs/plan.png',
      'docs/zeta.md',
      'readme.md',
    ];
    const expanded = new Set(['docs/plan.md']);

    const states = nestedRowStates(nestedFileView(paths, expanded), expanded, byName);

    expect(Object.fromEntries(states)).toEqual({
      'docs/plan.md': { kind: 'page', expanded: true, posInSet: 1, setSize: 2 },
      'docs/zeta.md': { kind: 'sibling', posInSet: 2, setSize: 2 },
      'docs/plan.pdf': {
        kind: 'nested',
        page: 'docs/plan.md',
        level: 3,
        posInSet: 1,
        setSize: 2,
      },
      'docs/plan.png': {
        kind: 'nested',
        page: 'docs/plan.md',
        level: 3,
        posInSet: 2,
        setSize: 2,
      },
    });
  });

  test('a collapsed page is still announced as one that can expand', () => {
    const paths = ['plan.md', 'plan.pdf', 'readme.md'];

    const states = nestedRowStates(nestedFileView(paths, new Set()), new Set(), byName);

    expect(states.get('plan.md')).toEqual({
      kind: 'page',
      expanded: false,
      posInSet: 1,
      setSize: 2,
    });
    expect(states.has('plan.pdf')).toBe(false);
  });
});
