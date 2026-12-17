import { describe, expect, test } from 'vitest';
import {
  applyDeleteToDocuments,
  applyDuplicateToDocuments,
  applyRenameToDocuments,
  canonicalizeAssetTargetForDelete,
  remapActivePath,
  targetIdentity,
} from './file-tree-operations';
import type { FileEntry } from './file-tree-utils';

const documents: FileEntry[] = [
  {
    kind: 'document',
    documentPath: 'docs/notes.md',
    size: 10,
    modified: '2026-04-13T00:00:00.000Z',
  },
  {
    kind: 'document',
    documentPath: 'docs/nested/page.md',
    size: 11,
    modified: '2026-04-13T00:00:00.000Z',
  },
  { kind: 'folder', path: 'docs/empty', size: 0, modified: '2026-04-13T00:00:00.000Z' },
  {
    kind: 'asset',
    path: 'docs/image.png',
    assetExt: '.png',
    mediaKind: 'image',
    size: 1,
    modified: '2026-04-13T00:00:00.000Z',
  },
  { kind: 'document', documentPath: 'README.md', size: 12, modified: '2026-04-13T00:00:00.000Z' },
];

describe('file-tree-operations', () => {
  test('applyRenameToDocuments remaps returned doc names', () => {
    expect(
      applyRenameToDocuments(documents, [
        { fromPath: 'docs/notes.md', toPath: 'docs/renamed.md' },
        { fromPath: 'docs/nested/page.md', toPath: 'guides/nested/page.md' },
      ]).map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.path)),
    ).toEqual([
      'docs/renamed.md',
      'guides/nested/page.md',
      'docs/empty',
      'docs/image.png',
      'README.md',
    ]);
  });

  test('applyRenameToDocuments gives a page renamed to another page extension that extension', () => {
    const [renamed] = applyRenameToDocuments(
      [{ kind: 'document', documentPath: 'docs/notes.md', docExt: '.md', size: 10, modified: '' }],
      [{ fromPath: 'docs/notes.md', toPath: 'docs/notes.mdx' }],
    );

    expect(renamed).toMatchObject({
      kind: 'document',
      documentPath: 'docs/notes.mdx',
      docExt: '.mdx',
    });
  });

  test('applyRenameToDocuments remaps explicit folder and asset paths', () => {
    expect(
      applyRenameToDocuments(documents, [], [{ fromPath: 'docs', toPath: 'guides' }]).map(
        (entry) => (entry.kind === 'document' ? entry.documentPath : entry.path),
      ),
    ).toEqual([
      'guides/notes.md',
      'guides/nested/page.md',
      'guides/empty',
      'guides/image.png',
      'README.md',
    ]);
  });

  test('moves namesakes by folder without losing their distinct IDs or touching neighbors', () => {
    const rows = ['notes/plan.md', 'notes/plan.mdx', 'notes/solo.md', 'notes2/plan.md'].map(
      (documentPath, i) => ({
        kind: 'document' as const,
        documentPath,
        entryKey: `doc:${i}`,
        size: 1,
        modified: '',
      }),
    );
    expect(
      applyRenameToDocuments(rows, [], [{ fromPath: 'notes', toPath: 'archive/notes' }]).map(
        (row) => [row.entryKey, row.kind === 'document' && row.documentPath],
      ),
    ).toEqual([
      ['doc:0', 'archive/notes/plan.md'],
      ['doc:1', 'archive/notes/plan.mdx'],
      ['doc:2', 'archive/notes/solo.md'],
      ['doc:3', 'notes2/plan.md'],
    ]);
  });

  test('applyRenameToDocuments remaps explicit asset renames', () => {
    expect(
      applyRenameToDocuments(
        documents,
        [],
        [],
        [{ fromPath: 'docs/image.png', toPath: 'docs/hero.png' }],
      ).map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.path)),
    ).toEqual(['docs/notes.md', 'docs/nested/page.md', 'docs/empty', 'docs/hero.png', 'README.md']);
  });

  test('applyRenameToDocuments converts a markdown document renamed to a non-document file', () => {
    const [renamed] = applyRenameToDocuments(
      [
        {
          kind: 'document',
          documentPath: 'docs/notes.md',
          docExt: '.md',
          size: 10,
          modified: 'now',
        },
      ],
      [],
      [],
      [{ fromPath: 'docs/notes.md', toPath: 'docs/notes.txt' }],
    );

    expect(renamed).toEqual({
      kind: 'asset',
      path: 'docs/notes.txt',
      assetExt: 'txt',
      mediaKind: null,
      size: 10,
      modified: 'now',
      referencedBy: [],
    });
  });

  test('applyRenameToDocuments converts a non-document file renamed to markdown', () => {
    const [renamed] = applyRenameToDocuments(
      [
        {
          kind: 'asset',
          path: 'docs/notes.txt',
          assetExt: 'txt',
          mediaKind: null,
          size: 10,
          modified: 'now',
        },
      ],
      [],
      [],
      [{ fromPath: 'docs/notes.txt', toPath: 'docs/notes.md' }],
    );

    expect(renamed).toEqual({
      kind: 'document',
      documentPath: 'docs/notes.md',
      docExt: '.md',
      size: 10,
      modified: 'now',
    });
  });

  test('applyDeleteToDocuments removes all deleted doc names', () => {
    expect(
      applyDeleteToDocuments(documents, ['docs/notes.md', 'docs/nested/page.md']).map((entry) =>
        entry.kind === 'document' ? entry.documentPath : entry.path,
      ),
    ).toEqual(['docs/empty', 'docs/image.png', 'README.md']);
  });

  test('applyDeleteToDocuments removes explicit deleted assets', () => {
    expect(
      applyDeleteToDocuments(documents, [], undefined, ['docs/image.png']).map((entry) =>
        entry.kind === 'document' ? entry.documentPath : entry.path,
      ),
    ).toEqual(['docs/notes.md', 'docs/nested/page.md', 'docs/empty', 'README.md']);
  });

  test('applyDeleteToDocuments removes explicit folder and asset descendants', () => {
    expect(
      applyDeleteToDocuments(documents, ['docs/notes.md', 'docs/nested/page.md'], 'docs').map(
        (entry) => (entry.kind === 'document' ? entry.documentPath : entry.path),
      ),
    ).toEqual(['README.md']);
  });

  test('canonicalizeAssetTargetForDelete restores the asset extension from documents', () => {
    expect(
      canonicalizeAssetTargetForDelete(
        { kind: 'asset', path: 'docs/image', name: 'image' },
        documents,
      ),
    ).toEqual({ kind: 'asset', path: 'docs/image.png', name: 'image.png' });
  });

  test('canonicalizeAssetTargetForDelete leaves ambiguous extensionless assets unchanged', () => {
    expect(
      canonicalizeAssetTargetForDelete({ kind: 'asset', path: 'docs/image', name: 'image' }, [
        ...documents,
        {
          kind: 'asset',
          path: 'docs/image.jpg',
          assetExt: '.jpg',
          mediaKind: 'image',
          size: 1,
          modified: '2026-04-13T00:00:00.000Z',
        },
      ]),
    ).toEqual({ kind: 'asset', path: 'docs/image', name: 'image' });
  });

  test('canonicalizeAssetTargetForDelete only matches sibling assets', () => {
    expect(
      canonicalizeAssetTargetForDelete({ kind: 'asset', path: 'docs/image', name: 'image' }, [
        {
          kind: 'asset',
          path: 'docs/image.more/nested.png',
          assetExt: '.png',
          mediaKind: 'image',
          size: 1,
          modified: '2026-04-13T00:00:00.000Z',
        },
      ]),
    ).toEqual({ kind: 'asset', path: 'docs/image', name: 'image' });
  });

  test('applyDuplicateToDocuments adds a duplicated file with the extension of its copy path', () => {
    const next = applyDuplicateToDocuments(
      [
        {
          kind: 'document',
          documentPath: 'docs/source.mdx',
          docExt: '.mdx',
          size: 42,
          modified: '2026-04-13T00:00:00.000Z',
        },
      ],
      {
        kind: 'file',
        path: 'docs/source.mdx',
        name: 'source.mdx',
      },
      {
        kind: 'file',
        path: 'docs/source copy.mdx',
        duplicatedPaths: ['docs/source copy.mdx'],
      },
      '2026-05-20T00:00:00.000Z',
    );

    expect(next).toEqual([
      {
        kind: 'document',
        documentPath: 'docs/source.mdx',
        docExt: '.mdx',
        size: 42,
        modified: '2026-04-13T00:00:00.000Z',
      },
      {
        kind: 'document',
        documentPath: 'docs/source copy.mdx',
        docExt: '.mdx',
        size: 42,
        modified: '2026-05-20T00:00:00.000Z',
      },
    ]);
  });

  test('applyDuplicateToDocuments adds a duplicated asset as an unreferenced asset row', () => {
    const source: FileEntry = {
      kind: 'asset',
      path: 'img/john.png',
      assetExt: '.png',
      mediaKind: 'image',
      size: 2048,
      modified: '2026-04-13T00:00:00.000Z',
      referencedBy: ['notes/page'],
    };
    const next = applyDuplicateToDocuments(
      [source],
      { kind: 'asset', path: 'img/john.png', name: 'john.png' },
      { kind: 'asset', path: 'img/john copy.png', duplicatedPaths: [] },
      '2026-05-20T00:00:00.000Z',
    );

    expect(next).toEqual([
      source,
      {
        kind: 'asset',
        path: 'img/john copy.png',
        assetExt: '.png',
        mediaKind: 'image',
        size: 2048,
        modified: '2026-05-20T00:00:00.000Z',
        referencedBy: [],
      },
    ]);
  });

  test('applyDuplicateToDocuments derives an asset row from the copy path when the source is unlisted', () => {
    const next = applyDuplicateToDocuments(
      [],
      { kind: 'asset', path: 'img/clip.mp4', name: 'clip.mp4' },
      { kind: 'asset', path: 'img/clip copy.mp4', duplicatedPaths: [] },
      '2026-05-20T00:00:00.000Z',
    );

    expect(next).toEqual([
      {
        kind: 'asset',
        path: 'img/clip copy.mp4',
        assetExt: 'mp4',
        mediaKind: 'video',
        size: 0,
        modified: '2026-05-20T00:00:00.000Z',
        referencedBy: [],
      },
    ]);
  });

  test('applyDuplicateToDocuments adds only the copied folder until its own children are listed', () => {
    const next = applyDuplicateToDocuments(
      documents,
      {
        kind: 'folder',
        path: 'docs',
        name: 'docs',
      },
      {
        kind: 'folder',
        path: 'docs copy',
        duplicatedPaths: [],
      },
      '2026-05-20T00:00:00.000Z',
    );

    expect(
      next.map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.path)),
    ).toEqual([
      'docs/notes.md',
      'docs/nested/page.md',
      'docs/empty',
      'docs/image.png',
      'README.md',
      'docs copy',
    ]);
  });

  test('applyDuplicateToDocuments gives no copied row the ID of the row it was copied from', () => {
    const listed: FileEntry[] = [
      {
        kind: 'folder',
        entryKey: 'folder:F1',
        path: 'docs',
        size: 0,
        modified: '',
        hasChildren: false,
      },
      {
        kind: 'document',
        entryKey: 'doc:D1',
        documentPath: 'docs/notes.md',
        size: 1,
        modified: '',
      },
      { kind: 'folder', entryKey: 'folder:F2', path: 'docs/empty', size: 0, modified: '' },
    ];

    const next = applyDuplicateToDocuments(
      listed,
      { kind: 'folder', path: 'docs', name: 'docs' },
      {
        kind: 'folder',
        path: 'docs copy',
        duplicatedPaths: [],
        folderId: 'F3',
        hasChildren: true,
      },
      '2026-05-20T00:00:00.000Z',
    );

    expect(targetIdentity({ kind: 'file', path: 'docs/notes.md' }, next)).toEqual({ id: 'D1' });
    expect(next.at(-1)).toMatchObject({ path: 'docs copy', hasChildren: true });
    expect(targetIdentity({ kind: 'folder', path: 'docs copy' }, next)).toEqual({ id: 'F3' });
    expect(targetIdentity({ kind: 'folder', path: 'docs copy/empty' }, next)).toEqual({});
  });

  test('targetIdentity names the page at the target path when .md and .mdx share a stem', () => {
    const listed: FileEntry[] = [
      {
        kind: 'document',
        entryKey: 'doc:MD',
        documentPath: 'a.md',
        docExt: '.md',
        size: 1,
        modified: '',
      },
      {
        kind: 'document',
        entryKey: 'doc:MDX',
        documentPath: 'a.mdx',
        docExt: '.mdx',
        size: 1,
        modified: '',
      },
    ];

    expect(targetIdentity({ kind: 'file', path: 'a.mdx' }, listed)).toEqual({ id: 'MDX' });
    expect(targetIdentity({ kind: 'file', path: 'a.md' }, listed)).toEqual({ id: 'MD' });
  });

  test('targetIdentity names a link row by its link, never by what it points to', () => {
    const listed: FileEntry[] = [
      {
        kind: 'document',
        entryKey: 'symlink:S1',
        documentPath: 'CLAUDE.md',
        docExt: '',
        size: 0,
        modified: '',
        link: { target: 'docs/a.md', broken: false },
      },
      {
        kind: 'folder',
        entryKey: 'symlink:S2',
        path: 'notes',
        size: 0,
        modified: '',
        link: { target: 'docs', broken: false },
      },
    ];

    expect(targetIdentity({ kind: 'file', path: 'CLAUDE.md' }, listed)).toEqual({
      symlinkId: 'S1',
    });
    expect(targetIdentity({ kind: 'folder', path: 'notes' }, listed)).toEqual({ symlinkId: 'S2' });
  });

  test('remapActivePath returns renamed active path when present', () => {
    expect(
      remapActivePath('docs/notes.md', [{ fromPath: 'docs/notes.md', toPath: 'docs/renamed.md' }]),
    ).toBe('docs/renamed.md');
    expect(
      remapActivePath('README.md', [{ fromPath: 'docs/notes.md', toPath: 'docs/renamed.md' }]),
    ).toBe('README.md');
  });
});
