import {
  createWikiEmbedResolver,
  MarkdownManager,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  assetPathsBeforeMoves,
  createAssetMoveRewriteContext,
  createWikiRenameContext,
  rewriteAssetReferencesForMoves,
} from './managed-rename-rewrite.ts';
import { referenceRewriter } from './services/store-rename-references.ts';

const manager = new MarkdownManager({ extensions: sharedExtensions });

describe('PRD-9309 wiki asset rename semantics', () => {
  test('a known original catalog retains a destination that already existed', () => {
    const files = ['assets/pic.png', 'archive/pic.png', 'notes/pic.png'];
    expect(
      assetPathsBeforeMoves(
        new Map([['assets/pic.png', 'archive/pic.png']]),
        files,
        'before-commit',
      ),
    ).toEqual(files);
  });

  test('a committed catalog restores simultaneous move sources without chaining', () => {
    expect(
      assetPathsBeforeMoves(
        new Map([
          ['a/pic.png', 'b/pic.png'],
          ['b/pic.png', 'c/pic.png'],
        ]),
        ['b/pic.png', 'c/pic.png', 'notes/pic.png'],
        'after-commit',
      ),
    ).toEqual(['a/pic.png', 'b/pic.png', 'notes/pic.png']);
  });

  test.each([
    ['rename', 'assets/final.png'],
    ['move', 'archive/pic.png'],
  ])('%s keeps nested-page embeds resolvable', (_operation, destination) => {
    for (const target of ['pic.png', 'assets/pic.png', '/assets/pic.png']) {
      const result = rewriteAssetReferencesForMoves(
        `![[${target}|Hero]]\n`,
        { from: 'notes/deep/page', to: 'notes/deep/page' },
        createAssetMoveRewriteContext(new Map([['assets/pic.png', destination]]), [
          ...new Map([['assets/pic.png', destination]]).keys(),
        ]),
      );
      const rewrittenTarget = result.markdown.match(/!\[\[([^|]+)/)?.[1];
      expect(rewrittenTarget).toBeDefined();
      expect(createWikiEmbedResolver([destination])(rewrittenTarget ?? '', 'notes/deep/page')).toBe(
        destination,
      );
      expect(result.markdown).toContain('|Hero]]');
      expect(result.markdown).not.toContain('../');
    }
  });

  test.each(['assets/final.pdf', 'archive/spec.pdf'])(
    'file block brain targets follow %s',
    (destination) => {
      const result = rewriteAssetReferencesForMoves(
        '<WikiEmbedFile src="../../assets/spec.pdf" target="assets/spec.pdf" size="12 KB" />\n',
        { from: 'notes/deep/page', to: 'notes/deep/page' },
        createAssetMoveRewriteContext(new Map([['assets/spec.pdf', destination]]), [
          ...new Map([['assets/spec.pdf', destination]]).keys(),
        ]),
      );
      expect(manager.parse(result.markdown).content?.[0]?.attrs?.props).toMatchObject({
        src: `../../${destination}`,
        target: destination,
        size: '12 KB',
      });
      expect(result.rewrites).toBe(2);
    },
  );

  test('an unmoved nearer duplicate keeps its embed', () => {
    const markdown = '![[pic.png|Local]]\n';
    const result = rewriteAssetReferencesForMoves(
      markdown,
      { from: 'notes/page', to: 'notes/page' },
      createAssetMoveRewriteContext(new Map([['assets/pic.png', 'assets/final.png']]), [
        'assets/pic.png',
        'notes/pic.png',
      ]),
    );
    expect(result.markdown).toBe(markdown);
    expect(result.rewrites).toBe(0);
  });

  test('a move that changes the basename winner uses a brain path', () => {
    const result = rewriteAssetReferencesForMoves(
      '![[pic.png|Local]]\n',
      { from: 'notes/page', to: 'archive/page' },
      createAssetMoveRewriteContext(new Map([['notes/pic.png', 'far/pic.png']]), [
        'notes/pic.png',
        'archive/pic.png',
      ]),
    );
    expect(result.markdown).toBe('![[far/pic.png|Local]]\n');
    expect(result.rewrittenAssets).toEqual(new Set(['notes/pic.png']));
  });

  test('a brain target is independent of a file block src attribute', () => {
    const result = rewriteAssetReferencesForMoves(
      '<WikiEmbedFile src="assets/spec.pdf" target="assets/spec.pdf" />\n',
      { from: 'notes/page', to: 'notes/page' },
      createAssetMoveRewriteContext(new Map([['assets/spec.pdf', 'assets/final.pdf']]), [
        ...new Map([['assets/spec.pdf', 'assets/final.pdf']]).keys(),
      ]),
    );
    expect(result.markdown).toContain('target="assets/final.pdf"');
  });
  test('plain wiki links and embeds keep their respective duplicate-name resolution', () => {
    const result = rewriteAssetReferencesForMoves(
      '[[pic.png]] ![[pic.png]]\n',
      { from: 'notes/page', to: 'notes/page' },
      createAssetMoveRewriteContext(new Map([['assets/pic.png', 'assets/final.png']]), [
        'assets/pic.png',
        'notes/pic.png',
      ]),
    );
    expect(result.markdown).toBe('[[final.png]] ![[pic.png]]\n');
  });

  test('an unrenderable file target is not counted as a rewritten asset', () => {
    const markdown = '<WikiEmbedFile src="other.pdf" target="assets/spec.pdf" />\n';
    const result = rewriteAssetReferencesForMoves(
      markdown,
      { from: 'notes/page', to: 'notes/page' },
      createAssetMoveRewriteContext(new Map([['assets/spec.pdf', 'assets/new "spec".pdf']]), [
        ...new Map([['assets/spec.pdf', 'assets/new "spec".pdf']]).keys(),
      ]),
    );
    expect(result.markdown).toBe(markdown);
    expect(result.rewrites).toBe(0);
    expect(result.rewrittenAssets.size).toBe(0);
  });
  test('a file block bare target follows its explicit source despite a nearer duplicate', () => {
    const result = rewriteAssetReferencesForMoves(
      '<WikiEmbedFile src="../assets/spec.pdf" target="spec.pdf" />\n',
      { from: 'notes/page', to: 'notes/page' },
      createAssetMoveRewriteContext(new Map([['assets/spec.pdf', 'assets/final.pdf']]), [
        'assets/spec.pdf',
        'notes/spec.pdf',
      ]),
    );
    expect(result.markdown).toBe(
      '<WikiEmbedFile src="../assets/final.pdf" target="final.pdf" />\n',
    );
  });

  test('successive operations observe a changed catalog even when its array is reused', () => {
    const files = ['assets/pic.png'];
    const moves = new Map([['assets/pic.png', 'assets/final.png']]);
    const page = { from: 'notes/page', to: 'notes/page' };
    expect(
      rewriteAssetReferencesForMoves(
        '![[pic.png]]',
        page,
        createAssetMoveRewriteContext(moves, files),
      ).markdown,
    ).toBe('![[final.png]]');
    files.push('notes/pic.png');
    expect(
      rewriteAssetReferencesForMoves(
        '![[pic.png]]',
        page,
        createAssetMoveRewriteContext(moves, files),
      ).markdown,
    ).toBe('![[pic.png]]');
  });

  test('a carried file block keeps project target semantics during a folder move', () => {
    const rewrite = referenceRewriter(
      createWikiRenameContext(['docs/page'], new Map([['docs/page', 'archive/page']])),
      [{ fromPath: 'docs/spec.pdf', toPath: 'archive/spec.pdf' }],
      [],
      ['docs/spec.pdf'],
    );
    expect(
      rewrite(
        '<WikiEmbedFile src="spec.pdf" target="docs/spec.pdf" />\n',
        'docs/page',
        'archive/page',
      ).markdown,
    ).toBe('<WikiEmbedFile src="spec.pdf" target="archive/spec.pdf" />\n');
  });
});
