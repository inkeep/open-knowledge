import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  BacklinkCountsSuccessSchema,
  BacklinkEntrySchema,
  BacklinksSuccessSchema,
  DocumentListEntrySchema,
  documentListEntryOf,
  ForwardLinkAssetSchema,
  ForwardLinkEntrySchema,
  ForwardLinkExternalSchema,
  ForwardLinkResolvedDocumentSchema,
  ForwardLinksSuccessSchema,
  LinkGraphEdgeSchema,
  LinkGraphExternalNodeSchema,
  LinkGraphNodeSchema,
  LinkGraphResolvedDocumentNodeSchema,
  LinkGraphSuccessSchema,
  ProblemTypeSchema,
  publishedScanVerdict,
  publishedStoredFileReason,
  StoredFileReasonInputSchema,
  StoredFileReasonSchema,
  storedFileReasonSpelling,
} from './index.ts';

describe('ProblemTypeSchema cluster C URN tokens', () => {
  test('document-not-available is valid', () => {
    expect(ProblemTypeSchema.safeParse('urn:openknowledge:error:doc-not-available').success).toBe(
      true,
    );
  });
  test('backlink-index-not-configured is valid', () => {
    expect(
      ProblemTypeSchema.safeParse('urn:openknowledge:error:backlink-index-not-configured').success,
    ).toBe(true);
  });
});

describe('the saved listing entry', () => {
  const page = {
    kind: 'document',
    docName: 'notes/plan',
    path: 'notes/plan.md',
    docExt: '.md',
    isSymlink: false,
    canonicalDocName: null,
    targetPath: null,
    createdAt: '2026-11-01T08:00:00.000Z',
  } as const;

  test.each([
    [
      'a saved modified',
      '2026-11-30T09:00:00.000Z',
      () => DocumentListEntrySchema.parse({ ...page, modified: '2026-11-30T09:00:00.000Z' }),
    ],
    [
      'a saved updatedAt',
      '2026-11-29T08:00:00.000Z',
      () => DocumentListEntrySchema.parse({ ...page, updatedAt: '2026-11-29T08:00:00.000Z' }),
    ],
    [
      'a saved empty updatedAt',
      undefined,
      () => DocumentListEntrySchema.parse({ ...page, updatedAt: '' }),
    ],
  ])('a row carrying %s reads as an entry whose modified is %s', (_case, modified, readRow) => {
    const entry = documentListEntryOf(readRow());
    expect(entry.modified).toBe(modified);
    expect(entry).not.toHaveProperty('updatedAt');
    expect(DocumentListEntrySchema.safeParse(entry).success).toBe(true);
  });
});

describe('DocumentListEntrySchema', () => {
  test('parses a non-symlink entry', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        docName: 'pages/foo',
        path: 'pages/foo.md',
        docExt: '.md',
        size: 142,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
      }).success,
    ).toBe(true);
  });
  test('parses a symlink alias entry', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        docName: 'foo',
        path: 'foo.md',
        docExt: '.md',
        size: 142,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: true,
        canonicalDocName: 'target',
        targetPath: 'target.md',
      }).success,
    ).toBe(true);
  });
  test('rejects negative size', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        docName: 'foo',
        path: 'foo.md',
        docExt: '.md',
        size: -1,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
      }).success,
    ).toBe(false);
  });
  test('parses an asset entry with mediaKind: image', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'asset',
        docName: 'media/photo.png',
        docExt: '.png',
        size: 4096,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
        path: 'media/photo.png',
        assetExt: '.png',
        mediaKind: 'image',
        referencedBy: ['guide'],
      }).success,
    ).toBe(true);
  });
  test('parses an asset entry with mediaKind: video', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'asset',
        docName: 'media/clip.mp4',
        docExt: '.mp4',
        size: 1048576,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
        path: 'media/clip.mp4',
        assetExt: '.mp4',
        mediaKind: 'video',
        referencedBy: ['guide'],
      }).success,
    ).toBe(true);
  });
  test('parses an asset entry with mediaKind: null (non-renderable extension)', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'asset',
        docName: 'media/data.csv',
        docExt: '.csv',
        size: 2048,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
        path: 'media/data.csv',
        assetExt: '.csv',
        mediaKind: null,
        referencedBy: ['guide'],
      }).success,
    ).toBe(true);
  });

  test('parses asset entries with mediaKind: pdf and audio (sidebar-renderable)', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'asset',
        docName: 'media/paper.pdf',
        docExt: '.pdf',
        size: 4096,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
        path: 'media/paper.pdf',
        assetExt: '.pdf',
        mediaKind: 'pdf',
        referencedBy: ['guide'],
      }).success,
    ).toBe(true);
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'asset',
        docName: 'media/song.mp3',
        docExt: '.mp3',
        size: 8192,
        modified: '2026-04-30T00:00:00Z',
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
        path: 'media/song.mp3',
        assetExt: '.mp3',
        mediaKind: 'audio',
        referencedBy: ['guide'],
      }).success,
    ).toBe(true);
  });
  test('an asset entry keeps a record identity and a lowercase 64-hex digest, and refuses any other digest', () => {
    const row = {
      kind: 'asset',
      path: 'media/photo.png',
      assetExt: 'png',
      mediaKind: 'image',
      referencedBy: [],
      assetId: 'asset-photo',
    };
    const parsed = DocumentListEntrySchema.safeParse({ ...row, sha256: 'c'.repeat(64) });
    expect(parsed.success && [parsed.data.assetId, parsed.data.sha256]).toEqual([
      'asset-photo',
      'c'.repeat(64),
    ]);
    expect(DocumentListEntrySchema.safeParse({ ...row, sha256: 'C'.repeat(64) }).success).toBe(
      false,
    );
    expect(DocumentListEntrySchema.safeParse({ ...row, sha256: 'c'.repeat(63) }).success).toBe(
      false,
    );
    expect(DocumentListEntrySchema.safeParse({ ...row, assetId: '' }).success).toBe(false);
  });

  test('a stored asset carries its class, executable bit and scan verdict, and an extensionless name lists with an empty extension', () => {
    const row = {
      kind: 'asset',
      path: 'Makefile',
      assetExt: '',
      mediaKind: null,
      referencedBy: [],
      assetClass: 'text',
      executable: true,
      scanVerdict: 'flagged',
    };
    expect(DocumentListEntrySchema.parse(row)).toMatchObject(row);
    expect(DocumentListEntrySchema.safeParse({ ...row, assetClass: '' }).success).toBe(false);
  });

  test('values a newer host may add parse as sent, while a known kind keeps its required fields', () => {
    const asset = {
      kind: 'asset',
      path: 'models/cube.glb',
      assetExt: 'glb',
      mediaKind: 'model',
      referencedBy: [],
      assetClass: 'glb',
      scanVerdict: 'clean',
      assetReason: 'too-many-lines',
    };
    const link = {
      kind: 'symlink',
      path: 'shortcut',
      symlinkTarget: 'models',
      symlinkTargetKind: 'mount',
      symlinkBroken: false,
    };
    const mount = { kind: 'mount', path: 'shared', assetClass: 'drive', symlinkTarget: 'x' };
    const uploading = {
      kind: 'asset',
      path: 'clip.mov',
      assetExt: 'mov',
      referencedBy: [],
      state: 'scanning',
    };
    for (const entry of [asset, link, mount, uploading])
      expect(DocumentListEntrySchema.parse(entry)).toMatchObject(entry);
    expect(DocumentListEntrySchema.safeParse({ ...asset, assetExt: undefined }).success).toBe(
      false,
    );
    expect(DocumentListEntrySchema.safeParse({ ...link, symlinkBroken: undefined }).success).toBe(
      false,
    );
  });

  test('an intentionally retained text asset carries its reason in the closed reason enum', () => {
    const row = {
      kind: 'asset',
      path: 'notes.txt',
      assetExt: 'txt',
      mediaKind: 'text',
      referencedBy: [],
      assetClass: 'text',
      assetReason: 'retained_as_asset',
    } as const;
    expect(DocumentListEntrySchema.parse(row)).toMatchObject(row);
    expect(StoredFileReasonSchema.safeParse('retained_as_asset').success).toBe(true);
  });

  test.each([
    ['over-edit-limit', 'over_edit_limit'],
    ['not-utf8', 'not_utf8'],
    ['page-collision', 'page_collision'],
    ['protected-location', 'protected_location'],
    ['conversion-failed', 'conversion_failed'],
    ['retained-as-file', 'retained_as_asset'],
    ['retained_as_file', 'retained_as_asset'],
    ['svg', 'svg'],
  ])('a stored file reason an earlier server spelled %s reads as %s', (earlier, now) => {
    expect(StoredFileReasonInputSchema.parse(earlier)).toBe(now);
    expect(publishedStoredFileReason(earlier)).toBe(now);
    expect(publishedStoredFileReason(now)).toBe(now);
  });

  test('retained assets keep the durable upload spelling and publish only the new reason', () => {
    expect(storedFileReasonSpelling('retained_as_asset')).toBe('retained-as-file');
    expect(StoredFileReasonSchema.safeParse('retained_as_file').success).toBe(false);
    expect(StoredFileReasonInputSchema.safeParse('unknown').success).toBe(false);
  });

  test('a stored scan verdict is published in snake_case', () => {
    expect(publishedScanVerdict('not-scanned')).toBe('not_scanned');
    expect(publishedScanVerdict('flagged')).toBe('flagged');
    expect(publishedScanVerdict('a-verdict-added-later')).toBe('flagged');
  });

  test('folder IDs must be nonempty when present in a saved listing', () => {
    const folder = { kind: 'folder', path: 'notes' };
    expect(DocumentListEntrySchema.safeParse({ ...folder, folderId: 'folder-1' }).success).toBe(
      true,
    );
    expect(DocumentListEntrySchema.safeParse({ ...folder, folderId: '' }).success).toBe(false);
    expect(DocumentListEntrySchema.safeParse({ ...folder, folderId: 1 }).success).toBe(false);
  });

  test('a class or scan verdict belongs only on a stored asset', () => {
    const document = { kind: 'document', docName: 'guide', path: 'guide.md' };
    const folder = { kind: 'folder', path: 'notes' };
    const uploading = {
      kind: 'asset',
      path: 'clip.mov',
      assetExt: 'mov',
      referencedBy: [],
      state: 'uploading',
    };
    for (const entry of [document, folder, uploading]) {
      expect(DocumentListEntrySchema.safeParse(entry).success).toBe(true);
      for (const field of [
        { assetClass: 'text' },
        { scanVerdict: 'not_scanned' },
        { assetReason: 'svg' },
      ])
        expect(DocumentListEntrySchema.safeParse({ ...entry, ...field }).success).toBe(false);
    }
  });

  test('an executable bit belongs on a stored asset or a document, never on a folder or an unfinished upload', () => {
    const document = {
      kind: 'document',
      docName: 'scripts/run.sh',
      path: 'scripts/run.sh',
      docExt: '',
    };
    expect(DocumentListEntrySchema.parse({ ...document, executable: true })).toMatchObject({
      kind: 'document',
      docName: 'scripts/run.sh',
      executable: true,
    });
    const folder = { kind: 'folder', path: 'notes' };
    const uploading = {
      kind: 'asset',
      path: 'clip.mov',
      assetExt: 'mov',
      referencedBy: [],
      state: 'uploading',
    };
    for (const entry of [folder, uploading])
      expect(DocumentListEntrySchema.safeParse({ ...entry, executable: false }).success).toBe(
        false,
      );
  });

  test('parses a folder entry with path only', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'folder',
        path: 'notes/empty',
        size: 0,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(true);
  });
  test('rejects a folder entry with docName present', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'folder',
        docName: 'notes/empty',
        path: 'notes/empty',
        size: 0,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(false);
  });
  test('rejects a folder entry without path', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'folder',
        size: 0,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(false);
  });
  test('rejects a folder entry with asset fields populated', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'folder',
        path: 'notes/empty',
        assetExt: '.png',
        referencedBy: ['guide'],
        size: 0,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(false);
  });
  test('parses a file entry with path (and optional assetExt)', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'file',
        path: 'packages/app/src/components/FileTree.tsx',
        size: 4096,
        modified: '2026-04-30T00:00:00Z',
        assetExt: 'tsx',
      }).success,
    ).toBe(true);
  });
  test('parses a file entry with no extension', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'file',
        path: 'LICENSE',
        size: 1024,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(true);
  });
  test('parses a file entry with docName mirror of path', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'file',
        docName: 'data/example.csv',
        path: 'data/example.csv',
        size: 64,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(true);
  });
  test('rejects a file entry without path', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'file',
        size: 0,
        modified: '2026-04-30T00:00:00Z',
      }).success,
    ).toBe(false);
  });
  test('rejects a file entry with mediaKind populated', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'file',
        path: 'data/example.csv',
        size: 0,
        modified: '2026-04-30T00:00:00Z',
        mediaKind: 'text',
      }).success,
    ).toBe(false);
  });
  test('rejects a file entry with referencedBy populated', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'file',
        path: 'data/example.csv',
        size: 0,
        modified: '2026-04-30T00:00:00Z',
        referencedBy: ['guide'],
      }).success,
    ).toBe(false);
  });
  test('keeps an empty docExt for a document whose name already carries its extension', () => {
    const result = DocumentListEntrySchema.safeParse({
      kind: 'document',
      docName: 'notes.txt',
      path: 'notes.txt',
      docExt: '',
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.docExt).toBe('');
  });
  test('rejects an entry of a kind a newer host may add when it has no path', () => {
    expect(DocumentListEntrySchema.safeParse({ kind: 'mount', path: 'shared' }).success).toBe(true);
    expect(DocumentListEntrySchema.safeParse({ kind: 'mount' }).success).toBe(false);
  });
  test('rejects a document entry without its path', () => {
    expect(
      DocumentListEntrySchema.safeParse({ kind: 'document', docName: 'notes', docExt: '.md' })
        .success,
    ).toBe(false);
  });
  test('defaults an absent docExt to .md', () => {
    const result = DocumentListEntrySchema.safeParse({
      kind: 'document',
      docName: 'notes',
      path: 'notes.md',
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.docExt).toBe('.md');
  });
  test('rejects a null or non-string docExt', () => {
    expect(
      DocumentListEntrySchema.safeParse({ kind: 'document', docName: 'notes', docExt: null })
        .success,
    ).toBe(false);
    expect(
      DocumentListEntrySchema.safeParse({ kind: 'document', docName: 'notes', docExt: 7 }).success,
    ).toBe(false);
  });
});

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';

describe('BacklinkEntrySchema', () => {
  test('parses with an anchor present', () => {
    expect(
      BacklinkEntrySchema.safeParse({
        id: DOC_ID,
        path: 'alpha.md',
        title: 'Alpha',
        anchor: 'intro',
      }).success,
    ).toBe(true);
  });
  test('parses with a null anchor', () => {
    expect(
      BacklinkEntrySchema.safeParse({
        id: DOC_ID,
        path: 'alpha.md',
        title: 'Alpha',
        anchor: null,
      }).success,
    ).toBe(true);
  });
  test('rejects an empty path', () => {
    expect(
      BacklinkEntrySchema.safeParse({
        id: DOC_ID,
        path: '',
        title: 'Alpha',
        anchor: null,
      }).success,
    ).toBe(false);
  });
});

describe('BacklinksSuccessSchema', () => {
  test('parses success body with empty items', () => {
    expect(
      BacklinksSuccessSchema.safeParse({
        items: [],
        nextCursor: null,
        unindexedDocuments: [],
        unindexedDocumentCount: 0,
      }).success,
    ).toBe(true);
  });
  test('rejects a body that names its backlinks under the old key', () => {
    expect(
      BacklinksSuccessSchema.safeParse({
        backlinks: [],
        unindexedDocuments: [],
        unindexedDocumentCount: 0,
      }).success,
    ).toBe(false);
  });
});

describe('BacklinkCountsSuccessSchema', () => {
  test('parses an empty count map', () => {
    expect(BacklinkCountsSuccessSchema.safeParse({ counts: {} }).success).toBe(true);
  });
  test('parses populated counts', () => {
    expect(
      BacklinkCountsSuccessSchema.safeParse({
        counts: { 'alpha.md': 3, 'beta.md': 0, 'guides/gamma.md': 12 },
      }).success,
    ).toBe(true);
  });
  test('rejects negative counts', () => {
    expect(BacklinkCountsSuccessSchema.safeParse({ counts: { 'alpha.md': -1 } }).success).toBe(
      false,
    );
  });
});

describe('ForwardLinkEntrySchema', () => {
  test('parses a resolved document row', () => {
    expect(
      ForwardLinkResolvedDocumentSchema.safeParse({
        kind: 'document',
        target: 'beta',
        id: DOC_ID,
        path: 'beta.md',
        title: 'Beta',
        anchor: null,
      }).success,
    ).toBe(true);
  });
  test('parses external kind', () => {
    expect(
      ForwardLinkExternalSchema.safeParse({
        kind: 'external',
        url: 'https://example.com/x',
        title: 'X',
      }).success,
    ).toBe(true);
  });
  test('discriminated union routes by kind and document status', () => {
    const resolved = ForwardLinkEntrySchema.safeParse({
      kind: 'document',
      target: 'beta',
      id: DOC_ID,
      path: 'beta.md',
      title: 'Beta',
      anchor: 'h1',
    });
    expect(resolved.success).toBe(true);
    if (resolved.success) {
      expect(resolved.data).toMatchObject({ kind: 'document' });
    }

    const missing = ForwardLinkEntrySchema.safeParse({
      kind: 'missing_document',
      target: 'guides/unwritten',
      anchor: null,
    });
    expect(missing.success).toBe(true);
    if (missing.success) {
      expect(missing.data).toMatchObject({ kind: 'missing_document' });
    }

    const folder = ForwardLinkEntrySchema.safeParse({
      kind: 'folder',
      target: 'guides',
      path: 'guides',
    });
    expect(folder.success).toBe(true);
    if (folder.success) {
      expect(folder.data.kind).toBe('folder');
    }

    const ext = ForwardLinkEntrySchema.safeParse({
      kind: 'external',
      url: 'https://example.com',
      title: 'Example',
    });
    expect(ext.success).toBe(true);
    if (ext.success) {
      expect(ext.data.kind).toBe('external');
    }
  });
  test('rejects a resolved document row without its id', () => {
    expect(
      ForwardLinkEntrySchema.safeParse({
        kind: 'document',
        target: 'beta',
        path: 'beta.md',
        title: 'Beta',
        anchor: null,
      }).success,
    ).toBe(false);
  });
  test('rejects unknown kind', () => {
    expect(ForwardLinkEntrySchema.safeParse({ kind: 'mystery' }).success).toBe(false);
  });
});

describe('ForwardLinkAssetSchema', () => {
  test('parses a missing-file row (link to an absent local file)', () => {
    expect(
      ForwardLinkAssetSchema.safeParse({
        kind: 'missing',
        target: 'report.pdf',
        reason: 'no_such_asset',
        references: [{ role: 'link', line: 2, column: 4 }],
      }).success,
    ).toBe(true);
  });
  test('parses a missing-image row (HTML img to an absent local image)', () => {
    expect(
      ForwardLinkAssetSchema.safeParse({
        kind: 'missing',
        target: 'pic.png',
        reason: 'no_such_asset',
        references: [{ role: 'image', line: 0, column: 0 }],
      }).success,
    ).toBe(true);
  });
  test('parses a resolved image row with its asset id and path', () => {
    const result = ForwardLinkAssetSchema.safeParse({
      kind: 'resolved',
      target: 'logo.svg',
      id: 'ast_01jcx3r7m8e9fq2v5w6yz0abcd',
      path: 'logo.svg',
      references: [{ role: 'image', line: 1, column: 5 }],
    });
    expect(result.success).toBe(true);
    if (result.success)
      expect(result.data).toMatchObject({
        id: 'ast_01jcx3r7m8e9fq2v5w6yz0abcd',
        path: 'logo.svg',
      });
  });

  test('refuses a resolved row without an id', () => {
    const result = ForwardLinkAssetSchema.safeParse({
      kind: 'resolved',
      target: 'logo.svg',
      id: null,
      path: 'logo.svg',
      references: [{ role: 'image', line: 1, column: 5 }],
    });
    expect(result.success).toBe(false);
  });
  test('parses an untracked row as a path with no id', () => {
    const result = ForwardLinkAssetSchema.safeParse({
      kind: 'untracked',
      target: 'dist/logo.svg',
      path: 'dist/logo.svg',
      references: [{ role: 'image', line: 1, column: 5 }],
    });
    expect(result.success).toBe(true);
    if (result.success)
      expect(result.data).toEqual({
        kind: 'untracked',
        target: 'dist/logo.svg',
        path: 'dist/logo.svg',
        references: [{ role: 'image', line: 1, column: 5 }],
      });
  });
  test('parses one row carrying every reference to the same asset', () => {
    const result = ForwardLinkAssetSchema.safeParse({
      kind: 'missing',
      target: 'data.csv',
      reason: 'no_such_asset',
      references: [
        { role: 'link', line: 3, column: 0 },
        { role: 'image', line: 9, column: 2 },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.references).toEqual([
        { role: 'link', line: 3, column: 0 },
        { role: 'image', line: 9, column: 2 },
      ]);
    }
  });
  test('tolerates an unknown reason or reference role (open enums — forward-compat)', () => {
    expect(
      ForwardLinkAssetSchema.safeParse({
        kind: 'unresolvable',
        target: 'x',
        reason: 'future-reason',
        references: [{ role: 'future-role', line: 0, column: 0 }],
      }).success,
    ).toBe(true);
  });
  test('rejects a row with no references', () => {
    expect(
      ForwardLinkAssetSchema.safeParse({
        kind: 'missing',
        target: 'x.pdf',
        reason: 'no_such_asset',
        references: [],
      }).success,
    ).toBe(false);
  });
});

describe('ForwardLinksSuccessSchema', () => {
  test('parses success body', () => {
    expect(
      ForwardLinksSuccessSchema.safeParse({
        nextCursor: null,
        items: [
          {
            kind: 'document',
            target: 'beta',
            id: DOC_ID,
            path: 'beta.md',
            title: 'Beta',
            anchor: null,
          },
          { kind: 'external', url: 'https://example.com', title: 'Example' },
        ],
      }).success,
    ).toBe(true);
  });
  test('a response without assets stays valid; the field is undefined', () => {
    const result = ForwardLinksSuccessSchema.safeParse({
      nextCursor: null,
      items: [{ kind: 'missing_document', target: 'beta', anchor: null }],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.assets).toBeUndefined();
  });
  test('a current response carries assets alongside the items union', () => {
    const body = {
      nextCursor: null,
      items: [
        {
          kind: 'document',
          target: 'beta',
          id: DOC_ID,
          path: 'beta.md',
          title: 'Beta',
          anchor: null,
        },
      ],
      assets: [
        {
          kind: 'missing',
          target: 'missing.png',
          reason: 'no_such_asset',
          references: [{ role: 'image', line: 2, column: 0 }],
        },
      ],
    };
    const result = ForwardLinksSuccessSchema.safeParse(body);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual(body);
    }
  });
});

describe('LinkGraphNodeSchema', () => {
  test('parses a resolved document node with metadata', () => {
    expect(
      LinkGraphResolvedDocumentNodeSchema.safeParse({
        key: 'doc:foo',
        kind: 'document',
        target: 'foo',
        id: DOC_ID,
        path: 'foo.md',
        title: 'Foo',
        anchor: null,
        cluster: 'retrieval',
        category: 'concept',
        tags: ['search', 'vectors'],
        managed: false,
      }).success,
    ).toBe(true);
  });
  test('parses a resolved document node with no metadata', () => {
    expect(
      LinkGraphResolvedDocumentNodeSchema.safeParse({
        key: 'doc:foo',
        kind: 'document',
        target: 'foo',
        id: DOC_ID,
        path: 'foo.md',
        title: 'Foo',
        anchor: null,
        cluster: null,
        category: null,
        tags: [],
        managed: false,
      }).success,
    ).toBe(true);
  });
  test('rejects null tags on a resolved document node', () => {
    expect(
      LinkGraphResolvedDocumentNodeSchema.safeParse({
        key: 'doc:foo',
        kind: 'document',
        target: 'foo',
        id: DOC_ID,
        path: 'foo.md',
        title: 'Foo',
        anchor: null,
        cluster: null,
        category: null,
        tags: null,
        managed: false,
      }).success,
    ).toBe(false);
  });
  test('parses external node', () => {
    expect(
      LinkGraphExternalNodeSchema.safeParse({
        key: 'ext:https://example.com',
        kind: 'external',
        url: 'https://example.com',
        title: 'Example',
      }).success,
    ).toBe(true);
  });
  test('discriminated union rejects unknown kind', () => {
    expect(LinkGraphNodeSchema.safeParse({ key: 'a', kind: 'mystery' }).success).toBe(false);
  });
});

describe('LinkGraphEdgeSchema', () => {
  test('parses an edge', () => {
    expect(LinkGraphEdgeSchema.safeParse({ from: 'doc:a', to: 'doc:b' }).success).toBe(true);
  });
  test('rejects an empty from key', () => {
    expect(LinkGraphEdgeSchema.safeParse({ from: '', to: 'doc:b' }).success).toBe(false);
  });
});

describe('LinkGraphSuccessSchema', () => {
  test('parses an empty graph', () => {
    expect(
      LinkGraphSuccessSchema.safeParse({ nodes: [], links: [], truncated: false }).success,
    ).toBe(true);
  });
  test('parses a populated graph', () => {
    expect(
      LinkGraphSuccessSchema.safeParse({
        nodes: [
          {
            key: 'doc:a',
            kind: 'document',
            target: 'a',
            id: DOC_ID,
            path: 'a.md',
            title: 'A',
            anchor: null,
            cluster: null,
            category: null,
            tags: [],
            managed: false,
          },
          { key: 'doc:b', kind: 'missing_document', target: 'b' },
          { key: 'folder:guides', kind: 'folder', target: 'guides', path: 'guides' },
          {
            key: 'ext:https://example.com',
            kind: 'external',
            url: 'https://example.com',
            title: 'Example',
          },
        ],
        links: [
          { from: 'doc:a', to: 'doc:b' },
          { from: 'doc:a', to: 'folder:guides' },
          { from: 'doc:a', to: 'ext:https://example.com' },
        ],
        truncated: false,
      }).success,
    ).toBe(true);
  });
});

describe('hot list schemas under zod/compile', () => {
  test.each([['LinkGraphSuccessSchema', LinkGraphSuccessSchema]])(
    '%s compiles as a whole schema in strict mode',
    (_name, schema) => {
      expect(() => z.compile(schema, { strict: true })).not.toThrow();
    },
  );
});
