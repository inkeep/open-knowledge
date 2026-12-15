import { describe, expect, test } from 'vitest';
import {
  expandedFoldersMovedBy,
  type FolderExpansionState,
  foldersMovedBy,
  foldersStillCarried,
  treeMovesToConfirmedPaths,
  withPendingTreeMoves,
} from './file-tree-pending-moves';

describe('treeMovesToConfirmedPaths', () => {
  test('a move lands where the server stored its file, not where it was typed', () => {
    expect(
      treeMovesToConfirmedPaths(
        [
          { from: 'foo.md', to: 'Published.MDX' },
          { from: 'img/a.PNG', to: 'img/b.PNG' },
          { from: 'notes/', to: 'essays/' },
          { from: 'keep.md', to: 'kept.md' },
        ],
        [
          { fromPath: 'foo.md', toPath: 'Published.mdx' },
          { fromPath: 'notes/a.md', toPath: 'essays/a.md' },
          { fromPath: 'keep.md', toPath: 'kept.md' },
        ],
        [{ fromPath: 'img/a.PNG', toPath: 'img/b.png' }],
      ),
    ).toEqual([
      { from: 'foo.md', to: 'Published.mdx' },
      { from: 'img/a.PNG', to: 'img/b.png' },
      { from: 'notes/', to: 'essays/' },
      { from: 'keep.md', to: 'kept.md' },
    ]);
  });

  test('shows a settled move at the stored path only, with no row left at the typed one', () => {
    const settled = treeMovesToConfirmedPaths(
      [{ from: 'foo.md', to: 'Published.MDX' }],
      [{ fromPath: 'foo.md', toPath: 'Published.mdx' }],
      [],
    );

    expect(withPendingTreeMoves(['Published.mdx', 'foo.md', 'zzz.md'], settled).sort()).toEqual([
      'Published.mdx',
      'zzz.md',
    ]);
  });
});

describe('withPendingTreeMoves', () => {
  test('shows every file of a batch at its destination before the server confirms it', () => {
    const paths = ['src/a.md', 'src/b.md', 'src/c.md', 'keep.md'];
    const moves = [
      { from: 'src/a.md', to: 'dst/a.md' },
      { from: 'src/b.md', to: 'dst/b.md' },
      { from: 'src/c.md', to: 'dst/c.md' },
    ];

    expect(withPendingTreeMoves(paths, moves).sort()).toEqual([
      'dst/a.md',
      'dst/b.md',
      'dst/c.md',
      'keep.md',
    ]);
  });

  test('leaves a confirmed move where the server listing already puts it', () => {
    const paths = ['dst/a.md', 'src/b.md'];
    const moves = [
      { from: 'src/a.md', to: 'dst/a.md' },
      { from: 'src/b.md', to: 'dst/b.md' },
    ];

    expect(withPendingTreeMoves(paths, moves).sort()).toEqual(['dst/a.md', 'dst/b.md']);
  });

  test('moves a folder with everything under it, and nothing that only shares its prefix', () => {
    const paths = ['docs/', 'docs/a.md', 'docs/deep/b.md', 'docs-old/c.md'];
    const moves = [{ from: 'docs/', to: 'archive/docs/' }];

    expect(withPendingTreeMoves(paths, moves).sort()).toEqual([
      'archive/docs/',
      'archive/docs/a.md',
      'archive/docs/deep/b.md',
      'docs-old/c.md',
    ]);
  });

  test('returns the listing unchanged when no batch is in flight', () => {
    const paths = ['a.md', 'b/c.md'];

    expect(withPendingTreeMoves(paths, [])).toEqual(paths);
  });
});

describe('foldersMovedBy', () => {
  test('keeps the moved folders and the folders under them, and nothing that only shares a prefix', () => {
    const folders = [
      'archive/',
      'archive/docs/',
      'archive/docs/deep/',
      'archive/docs-old/',
      'keep/',
    ];
    const moves = [
      { from: 'docs/', to: 'archive/docs/' },
      { from: 'a.md', to: 'archive/a.md' },
    ];

    expect([...foldersMovedBy(folders, moves)].sort()).toEqual([
      'archive/docs/',
      'archive/docs/deep/',
    ]);
  });
});

function treeOf(states: Record<string, FolderExpansionState>) {
  return (folderPath: string): FolderExpansionState => states[folderPath] ?? 'absent';
}

describe('expandedFoldersMovedBy', () => {
  const listed = ['src/', 'src/docs/', 'src/docs/deep/', 'src/docs/closed/', 'keep/'];
  const moves = [{ from: 'src/docs/', to: 'archive/docs/' }];

  test('reads the tree at the destination once the tree has moved the folders', () => {
    const tree = treeOf({
      'archive/docs/': 'expanded',
      'archive/docs/deep/': 'expanded',
      'archive/docs/closed/': 'collapsed',
      'src/': 'expanded',
      'keep/': 'expanded',
    });

    expect([...expandedFoldersMovedBy(listed, moves, tree)].sort()).toEqual([
      'archive/docs/',
      'archive/docs/deep/',
    ]);
  });

  test('reads the tree at the source when the folders have not moved yet', () => {
    const tree = treeOf({
      'src/docs/': 'expanded',
      'src/docs/deep/': 'expanded',
      'src/docs/closed/': 'collapsed',
    });

    expect([...expandedFoldersMovedBy(listed, moves, tree)].sort()).toEqual([
      'archive/docs/',
      'archive/docs/deep/',
    ]);
  });
});

describe('foldersStillCarried', () => {
  const carried = new Set(['archive/docs/', 'archive/docs/deep/']);

  test('keeps a moved folder the tree shows open before the listing knows it', () => {
    const tree = treeOf({
      'archive/': 'expanded',
      'archive/docs/': 'expanded',
      'archive/docs/deep/': 'expanded',
    });

    expect([...foldersStillCarried(carried, ['archive/', 'src/docs/'], tree)].sort()).toEqual([
      'archive/docs/',
      'archive/docs/deep/',
    ]);
  });

  test('keeps a subfolder while its moved parent is listed without its contents', () => {
    const tree = treeOf({ 'archive/': 'expanded', 'archive/docs/': 'expanded' });

    expect([...foldersStillCarried(carried, ['archive/', 'archive/docs/'], tree)]).toEqual([
      'archive/docs/deep/',
    ]);
  });

  test('keeps a moved folder that a partial refresh left out of the tree for now', () => {
    const tree = treeOf({ 'archive/': 'expanded' });

    expect([...foldersStillCarried(carried, ['archive/', 'archive/keep.md'], tree)].sort()).toEqual(
      ['archive/docs/', 'archive/docs/deep/'],
    );
  });

  test('keeps a subfolder the listing just gained, until the tree shows it', () => {
    const tree = treeOf({ 'archive/': 'expanded', 'archive/docs/': 'expanded' });

    expect([
      ...foldersStillCarried(
        carried,
        ['archive/', 'archive/docs/', 'archive/docs/deep/', 'archive/docs/deep/a.md'],
        tree,
      ),
    ]).toEqual(['archive/docs/deep/']);
  });

  test('lets go of a folder the user collapsed', () => {
    const tree = treeOf({ 'archive/': 'expanded', 'archive/docs/': 'collapsed' });

    expect([...foldersStillCarried(carried, ['archive/'], tree)]).toEqual([]);
  });

  test('lets go of the folders under a moved folder that is gone from the tree', () => {
    const tree = treeOf({ 'archive/': 'expanded' });

    expect([...foldersStillCarried(new Set(['archive/docs/deep/']), ['archive/'], tree)]).toEqual(
      [],
    );
  });
});
