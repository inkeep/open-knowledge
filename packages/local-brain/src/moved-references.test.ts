import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { type LocalMoves, UnrewrittenMoves } from './moved-references.ts';

const NONE: LocalMoves = { docs: [], assets: [], folders: [], keepOwnLinks: [] };

function byOrigin(folders: LocalMoves['folders']): LocalMoves['folders'] {
  return [...folders].sort((left, right) => left.fromFolder.localeCompare(right.fromFolder));
}

test('a page moved twice before a rewrite reaches it once, from its first name to its last', () => {
  const moves = new UnrewrittenMoves();
  moves.doc(storedDocumentPath('trip/notes.md'), storedDocumentPath('journey/notes.md'), 'rebase');
  moves.doc(
    storedDocumentPath('journey/notes.md'),
    storedDocumentPath('journey/plan.md'),
    'rebase',
  );

  expect(moves.take()).toEqual({
    ...NONE,
    docs: [{ from: 'trip/notes.md', to: 'journey/plan.md' }],
  });
});

test('a page moved back to its first name before a rewrite produces no move', () => {
  const moves = new UnrewrittenMoves();
  moves.doc(storedDocumentPath('page.md'), storedDocumentPath('next.md'), 'rebase');
  moves.doc(storedDocumentPath('next.md'), storedDocumentPath('page.md'), 'rebase');

  expect(moves.take()).toEqual(NONE);
});

test('a page whose whole folder moved keeps its own links on its only move', () => {
  const moves = new UnrewrittenMoves();
  moves.doc(storedDocumentPath('notes/a.md'), storedDocumentPath('archive/a.md'), 'keep');

  expect(moves.take()).toEqual({
    ...NONE,
    docs: [{ from: 'notes/a.md', to: 'archive/a.md' }],
    keepOwnLinks: ['archive/a.md'],
  });
});

test('a page moved again after a move that kept its own links has them rebased from its first name', () => {
  const moves = new UnrewrittenMoves();
  moves.doc(storedDocumentPath('notes/a.md'), storedDocumentPath('archive/a.md'), 'keep');
  moves.doc(storedDocumentPath('archive/a.md'), storedDocumentPath('archive/x/a.md'), 'rebase');

  expect(moves.take()).toEqual({
    ...NONE,
    docs: [{ from: 'notes/a.md', to: 'archive/x/a.md' }],
  });
});

test('a page carried with its folder and then moved on its own has its own links rebased', () => {
  const moves = new UnrewrittenMoves();
  moves.doc(storedDocumentPath('trip/sub/a.md'), storedDocumentPath('journey/sub/a.md'), 'rebase');
  moves.doc(storedDocumentPath('journey/sub/a.md'), storedDocumentPath('journey/x/y/a.md'), 'keep');

  expect(moves.take()).toEqual({
    ...NONE,
    docs: [{ from: 'trip/sub/a.md', to: 'journey/x/y/a.md' }],
  });
});

test('an attachment moved twice reaches the rewrite once, and one moved back reaches it not at all', () => {
  const moves = new UnrewrittenMoves();
  moves.asset({ fromPath: 'a/pic.png', toPath: 'b/pic.png' });
  moves.asset({ fromPath: 'b/pic.png', toPath: 'b/pic2.png' });
  moves.asset({ fromPath: 'x.png', toPath: 'y.png' });
  moves.asset({ fromPath: 'y.png', toPath: 'x.png' });

  expect(moves.take()).toEqual({
    ...NONE,
    assets: [{ fromPath: 'a/pic.png', toPath: 'b/pic2.png' }],
  });
});

test('a folder renamed twice reaches the rewrite once, and one renamed back reaches it not at all', () => {
  const moves = new UnrewrittenMoves();
  moves.folder({ fromFolder: 'trip', toFolder: 'journey' });
  moves.folder({ fromFolder: 'journey', toFolder: 'voyage' });
  moves.folder({ fromFolder: 'old', toFolder: 'new' });
  moves.folder({ fromFolder: 'new', toFolder: 'old' });

  expect(moves.take()).toEqual({
    ...NONE,
    folders: [{ fromFolder: 'trip', toFolder: 'voyage' }],
  });
});

test('a folder renamed inside a folder that moved first is named from its first path', () => {
  const moves = new UnrewrittenMoves();
  moves.folder({ fromFolder: 'a', toFolder: 'b' });
  moves.folder({ fromFolder: 'b/trip', toFolder: 'b/journey' });

  expect(byOrigin(moves.take().folders)).toEqual([
    { fromFolder: 'a', toFolder: 'b' },
    { fromFolder: 'a/trip', toFolder: 'b/journey' },
  ]);
});

test('a folder renamed inside two folders that moved first is named from the deepest of them', () => {
  const moves = new UnrewrittenMoves();
  moves.folder({ fromFolder: 'a', toFolder: 'b' });
  moves.folder({ fromFolder: 'x', toFolder: 'b/x' });
  moves.folder({ fromFolder: 'b/x/sub', toFolder: 'b/x/sub2' });

  expect(byOrigin(moves.take().folders)).toEqual([
    { fromFolder: 'a', toFolder: 'b' },
    { fromFolder: 'x', toFolder: 'b/x' },
    { fromFolder: 'x/sub', toFolder: 'b/x/sub2' },
  ]);
});

test('a folder renamed inside two folders is named from the deeper of them even when the deeper one was recorded first', () => {
  const moves = new UnrewrittenMoves();
  moves.folder({ fromFolder: 'x', toFolder: 'b/x' });
  moves.folder({ fromFolder: 'a', toFolder: 'b' });
  moves.folder({ fromFolder: 'b/x/sub', toFolder: 'b/x/sub2' });

  expect(byOrigin(moves.take().folders)).toEqual([
    { fromFolder: 'a', toFolder: 'b' },
    { fromFolder: 'x', toFolder: 'b/x' },
    { fromFolder: 'x/sub', toFolder: 'b/x/sub2' },
  ]);
});

test('a folder that moves after a folder inside it moved takes that inner move to its new path', () => {
  const moves = new UnrewrittenMoves();
  moves.folder({ fromFolder: 'a/trip', toFolder: 'a/journey' });
  moves.folder({ fromFolder: 'a', toFolder: 'b' });

  expect(byOrigin(moves.take().folders)).toEqual([
    { fromFolder: 'a', toFolder: 'b' },
    { fromFolder: 'a/trip', toFolder: 'b/journey' },
  ]);
});

test('taking the moves empties every kind, so the next rewrite starts from the names links now use', () => {
  const moves = new UnrewrittenMoves();
  moves.doc(storedDocumentPath('notes/a.md'), storedDocumentPath('archive/a.md'), 'keep');
  moves.asset({ fromPath: 'pic.png', toPath: 'pic2.png' });
  moves.folder({ fromFolder: 'trip', toFolder: 'journey' });
  moves.take();

  expect(moves.take()).toEqual(NONE);

  moves.doc(storedDocumentPath('archive/a.md'), storedDocumentPath('archive/b.md'), 'rebase');
  expect(moves.take()).toEqual({ ...NONE, docs: [{ from: 'archive/a.md', to: 'archive/b.md' }] });
});
