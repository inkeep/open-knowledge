import { describe, expect, test } from 'vitest';
import {
  CreateFolderRequestSchema,
  CreateFolderSuccessSchema,
  CreatePageRequestSchema,
  CreatePageSuccessSchema,
  DeletePathRequestSchema,
  DeletePathSuccessSchema,
  DeletePathTrashFailureSchema,
  DocumentSchema,
  DuplicatePathRequestSchema,
  DuplicatePathSuccessSchema,
  EmptyRequestSchema,
  ImportedFileSchema,
  isStandingTrashDelete,
  normalizeMoveReceipt,
  ProblemTypeSchema,
  PublicDuplicatePathSuccessSchema,
  RemoveAssetLinksSuccessSchema,
  RenamedDocMappingSchema,
  RenamePathRequestSchema,
  RenamePathSuccessSchema,
  RenameRewrittenDocSchema,
  RewriteAssetLinksRequestSchema,
  RewriteAssetLinksSuccessSchema,
  RollbackRequestSchema,
  RollbackSuccessSchema,
  takesDocumentImport,
} from './index.ts';

describe('ImportedFileSchema', () => {
  const fields = {
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
    createdAt: '2026-12-11T14:00:00.000Z',
    updatedAt: '2026-12-11T14:00:00.000Z',
    executable: false,
    size: 4,
  };
  const document = {
    ...fields,
    id: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
    kind: 'document',
    path: 'notes/plan.md',
    title: 'Plan',
    documentType: 'markdown',
    version: 'e1.1',
  };
  const asset = {
    ...fields,
    id: 'ast_01jcx3r7m8e9fq2v5w6yz0abcd',
    kind: 'asset',
    path: 'src/app.ts',
    assetReason: 'not_utf8',
    contentType: 'application/octet-stream',
    assetClass: 'generic',
    mediaKind: null,
    sha256: null,
    etag: null,
    status: 'complete',
  };

  test('both import variants preserve capacity warnings', () => {
    const warnings = [{ code: 'capacity_near_full', detail: 'Storage is nearly full.' }];
    for (const item of [document, asset]) {
      expect(ImportedFileSchema.parse({ ...item, warnings })).toEqual({ ...item, warnings });
    }
    expect(DocumentSchema.parse({ ...document, warnings })).toEqual(document);
  });

  test.each([
    document,
    { ...document, path: 'notes/plan.mdx' },
    { ...document, documentType: 'text', path: 'src/app.ts' },
    asset,
    { ...asset, assetReason: 'unknown_reason' },
  ])('reads the complete $kind at $path', (answer) => {
    expect(ImportedFileSchema.parse(answer)).toEqual(answer);
  });

  test.each([
    { kind: 'page', path: 'notes/plan.md', docName: 'notes/plan', deduped: false },
    { kind: 'file', path: 'src/app.ts', assetId: 'asset-1', deduped: false },
    { ...asset, assetReason: 42 },
    { ...document, id: undefined },
  ])('refuses incomplete or invalid $kind metadata', (answer) => {
    expect(ImportedFileSchema.safeParse(answer).success).toBe(false);
  });
});

describe('Cluster B URN tokens (US-007)', () => {
  test('accepts the four new cluster B URNs', () => {
    for (const token of [
      'urn:openknowledge:error:doc-not-found',
      'urn:openknowledge:error:doc-already-exists',
      'urn:openknowledge:error:doc-not-open',
      'urn:openknowledge:error:rollback-not-configured',
    ]) {
      expect(ProblemTypeSchema.safeParse(token).success).toBe(true);
    }
  });
});

describe('RenamedDocMappingSchema', () => {
  test('parses a valid mapping', () => {
    const result = RenamedDocMappingSchema.safeParse({ fromDocName: 'a', toDocName: 'b' });
    expect(result.success).toBe(true);
  });
  test('rejects empty fromDocName', () => {
    expect(RenamedDocMappingSchema.safeParse({ fromDocName: '', toDocName: 'b' }).success).toBe(
      false,
    );
  });
  test('rejects missing toDocName', () => {
    expect(RenamedDocMappingSchema.safeParse({ fromDocName: 'a' }).success).toBe(false);
  });
});

describe('EmptyRequestSchema', () => {
  test('accepts empty object', () => {
    expect(EmptyRequestSchema.safeParse({}).success).toBe(true);
  });
  test('accepts unknown fields (loose)', () => {
    expect(EmptyRequestSchema.safeParse({ foo: 1 }).success).toBe(true);
  });
});

describe('CreatePageRequestSchema', () => {
  test('parses a valid path', () => {
    const result = CreatePageRequestSchema.safeParse({ path: 'foo/bar.md' });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.path).toBe('foo/bar.md');
  });
  test('rejects empty path', () => {
    expect(CreatePageRequestSchema.safeParse({ path: '' }).success).toBe(false);
  });
  test('rejects missing path', () => {
    expect(CreatePageRequestSchema.safeParse({}).success).toBe(false);
  });
  test('accepts agentId pass-through', () => {
    const result = CreatePageRequestSchema.safeParse({
      path: 'a.md',
      agentId: 'claude-1',
      agentName: 'Claude',
    });
    expect(result.success).toBe(true);
  });
});

describe('CreatePageSuccessSchema', () => {
  test('parses a valid response', () => {
    expect(CreatePageSuccessSchema.safeParse({ docName: 'foo' }).success).toBe(true);
  });
  test('rejects missing docName', () => {
    expect(CreatePageSuccessSchema.safeParse({}).success).toBe(false);
  });
});

describe('CreateFolderRequestSchema', () => {
  test('parses a valid folder path', () => {
    const result = CreateFolderRequestSchema.safeParse({ path: 'notes/projects' });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.path).toBe('notes/projects');
  });
  test('rejects empty path', () => {
    expect(CreateFolderRequestSchema.safeParse({ path: '' }).success).toBe(false);
  });
  test('rejects missing path', () => {
    expect(CreateFolderRequestSchema.safeParse({}).success).toBe(false);
  });
  test('accepts agentId + summary pass-through', () => {
    const result = CreateFolderRequestSchema.safeParse({
      path: 'notes',
      agentId: 'claude-1',
      agentName: 'Claude',
      summary: 'Create notes folder',
    });
    expect(result.success).toBe(true);
  });
});

describe('CreateFolderSuccessSchema', () => {
  test('parses a valid response', () => {
    expect(CreateFolderSuccessSchema.safeParse({ path: 'notes/projects' }).success).toBe(true);
  });
  test('rejects missing path', () => {
    expect(CreateFolderSuccessSchema.safeParse({}).success).toBe(false);
  });
});

describe('DuplicatePathRequestSchema', () => {
  test('accepts file, folder and asset duplicate requests', () => {
    expect(DuplicatePathRequestSchema.safeParse({ kind: 'file', path: 'notes/a' }).success).toBe(
      true,
    );
    expect(DuplicatePathRequestSchema.safeParse({ kind: 'folder', path: 'notes' }).success).toBe(
      true,
    );
    expect(DuplicatePathRequestSchema.safeParse({ kind: 'asset', path: 'a.png' }).success).toBe(
      true,
    );
  });
  test('rejects unsupported kind and empty path', () => {
    expect(DuplicatePathRequestSchema.safeParse({ kind: 'doc', path: 'a.png' }).success).toBe(
      false,
    );
    expect(DuplicatePathRequestSchema.safeParse({ kind: 'asset', path: '' }).success).toBe(false);
    expect(DuplicatePathRequestSchema.safeParse({ kind: 'file', path: '' }).success).toBe(false);
  });
});

describe('DuplicatePathSuccessSchema', () => {
  test('parses a valid response', () => {
    expect(
      DuplicatePathSuccessSchema.safeParse({
        kind: 'folder',
        path: 'notes copy',
        duplicatedDocNames: ['notes copy/a'],
      }).success,
    ).toBe(true);
  });
  test('validates the copied folder ID and child flag on the client', () => {
    const copy = { kind: 'folder', path: 'notes copy', duplicatedDocNames: [] };
    expect(
      PublicDuplicatePathSuccessSchema.safeParse({ ...copy, folderId: 'folder-1' }).success,
    ).toBe(true);
    expect(PublicDuplicatePathSuccessSchema.safeParse({ ...copy, folderId: '' }).success).toBe(
      false,
    );
    expect(PublicDuplicatePathSuccessSchema.safeParse({ ...copy, hasChildren: 1 }).success).toBe(
      false,
    );
  });

  test('parses an asset copy, which duplicates no documents', () => {
    expect(
      DuplicatePathSuccessSchema.safeParse({
        kind: 'asset',
        path: 'img/john copy.png',
        duplicatedDocNames: [],
      }).success,
    ).toBe(true);
  });
  test('rejects missing duplicatedDocNames', () => {
    expect(DuplicatePathSuccessSchema.safeParse({ kind: 'file', path: 'a copy' }).success).toBe(
      false,
    );
  });
});

describe('RenameRewrittenDocSchema', () => {
  test('parses a valid entry', () => {
    expect(RenameRewrittenDocSchema.safeParse({ docName: 'a', rewrites: 5 }).success).toBe(true);
  });
  test('rejects negative rewrites', () => {
    expect(RenameRewrittenDocSchema.safeParse({ docName: 'a', rewrites: -1 }).success).toBe(false);
  });
});

describe('RewriteAssetLinksRequestSchema', () => {
  test('parses a request naming the pages to rewrite', () => {
    expect(
      RewriteAssetLinksRequestSchema.safeParse({
        fromPath: 'image.png',
        toPath: 'pasted-20261005-120000.png',
        docNames: ['notes/trip'],
      }).success,
    ).toBe(true);
  });
  test('rejects a field the request does not define', () => {
    expect(
      RewriteAssetLinksRequestSchema.safeParse({
        fromPath: 'image.png',
        toPath: 'pasted-20261005-120000.png',
        docNames: ['notes/trip'],
        agentId: 'uploader',
      }).success,
    ).toBe(false);
  });
  test('rejects a request naming no page, or a blank page name', () => {
    for (const docNames of [[], ['']]) {
      expect(
        RewriteAssetLinksRequestSchema.safeParse({ fromPath: 'a.png', toPath: 'b.png', docNames })
          .success,
      ).toBe(false);
    }
  });
});

describe('RewriteAssetLinksSuccessSchema', () => {
  test('parses rewritten pages and pages skipped for a known reason', () => {
    expect(
      RewriteAssetLinksSuccessSchema.safeParse({
        rewrittenDocs: [{ docName: 'trip', rewrites: 2 }],
        skippedDocs: [
          { docName: 'gone', reason: 'not_found' },
          { docName: 'other', reason: 'not_linked' },
          { docName: 'fixed', reason: 'already_linked' },
        ],
      }).success,
    ).toBe(true);
  });
  test('keeps a skip reason this version does not know, since the published set can grow', () => {
    expect(
      RewriteAssetLinksSuccessSchema.parse({
        rewrittenDocs: [],
        skippedDocs: [{ docName: 'trip', reason: 'busy' }],
      }).skippedDocs,
    ).toEqual([{ docName: 'trip', reason: 'busy' }]);
  });
});

describe('RemoveAssetLinksSuccessSchema', () => {
  test('keeps a skip reason this version does not know, since the published set can grow', () => {
    expect(
      RemoveAssetLinksSuccessSchema.parse({
        removedDocs: [],
        skippedDocs: [{ docName: 'trip', reason: 'busy' }],
      }).skippedDocs,
    ).toEqual([{ docName: 'trip', reason: 'busy' }]);
  });
});

describe('RenamePathRequestSchema', () => {
  test('parses a valid file rename', () => {
    expect(
      RenamePathRequestSchema.safeParse({ kind: 'file', fromPath: 'a.md', toPath: 'b.md' }).success,
    ).toBe(true);
  });
  test('parses a valid folder rename', () => {
    expect(
      RenamePathRequestSchema.safeParse({ kind: 'folder', fromPath: 'a', toPath: 'b' }).success,
    ).toBe(true);
  });
  test('parses a valid asset rename', () => {
    expect(
      RenamePathRequestSchema.safeParse({
        kind: 'asset',
        fromPath: 'images/a.png',
        toPath: 'assets/a.png',
      }).success,
    ).toBe(true);
  });
  test('rejects unknown kind', () => {
    expect(
      RenamePathRequestSchema.safeParse({ kind: 'symlink', fromPath: 'a', toPath: 'b' }).success,
    ).toBe(false);
  });
  test('rejects empty fromPath', () => {
    expect(
      RenamePathRequestSchema.safeParse({ kind: 'file', fromPath: '', toPath: 'b' }).success,
    ).toBe(false);
  });
});

describe('RenamePathSuccessSchema', () => {
  test('parses an empty renamed list', () => {
    expect(
      RenamePathSuccessSchema.safeParse({
        renamed: [],
        renamedAssets: [],
        rewrittenDocs: [],
        skippedDocs: [],
        linksNotRewritten: null,
      }).success,
    ).toBe(true);
  });
  test('requires renamedAssets for response contract clarity', () => {
    expect(RenamePathSuccessSchema.safeParse({ renamed: [] }).success).toBe(false);
  });
  test('parses a populated list', () => {
    expect(
      RenamePathSuccessSchema.safeParse({
        renamed: [{ fromDocName: 'a', toDocName: 'b' }],
        renamedAssets: [],
        rewrittenDocs: [],
        skippedDocs: [],
        linksNotRewritten: null,
      }).success,
    ).toBe(true);
  });
  test('parses renamed asset mappings', () => {
    expect(
      RenamePathSuccessSchema.safeParse({
        renamed: [],
        renamedAssets: [{ fromPath: 'images/a.png', toPath: 'assets/a.png' }],
        rewrittenDocs: [{ docName: 'guide', rewrites: 2 }],
        skippedDocs: [],
        linksNotRewritten: null,
      }).success,
    ).toBe(true);
  });
});

describe('normalizeMoveReceipt', () => {
  const moved = { renamed: [{ fromDocName: 'a', toDocName: 'b' }], renamedAssets: [] };

  test.each(['too-many-linking-pages', 'too_many_linking_pages'])(
    'publishes the document limit when replaying a move saved with %s',
    (reason) => {
      const receipt = normalizeMoveReceipt({
        ...moved,
        linksNotRewritten: { reason, detail: 'Limit reached' },
      });
      expect(RenamePathSuccessSchema.parse(receipt).linksNotRewritten).toEqual({
        reason: 'too_many_linking_documents',
        detail: 'Limit reached',
      });
    },
  );

  test('fills lists and the stop reason an earlier receipt left out', () => {
    const normalized = normalizeMoveReceipt(moved);

    expect(normalized).toEqual({
      ...moved,
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    });
    expect(RenamePathSuccessSchema.safeParse(normalized).success).toBe(true);
  });

  test('keeps an explicit null list, so the receipt still fails validation', () => {
    for (const field of ['rewrittenDocs', 'skippedDocs'] as const) {
      const normalized = normalizeMoveReceipt({ ...moved, [field]: null });

      expect(normalized).toMatchObject({ [field]: null });
      expect(RenamePathSuccessSchema.safeParse(normalized).success).toBe(false);
    }
  });
});

describe('DeletePathRequestSchema', () => {
  test('parses a valid file delete', () => {
    expect(DeletePathRequestSchema.safeParse({ kind: 'file', path: 'a.md' }).success).toBe(true);
  });
  test('parses a valid folder delete', () => {
    expect(DeletePathRequestSchema.safeParse({ kind: 'folder', path: 'a' }).success).toBe(true);
  });
  test('parses a valid asset delete', () => {
    expect(DeletePathRequestSchema.safeParse({ kind: 'asset', path: 'images/a.png' }).success).toBe(
      true,
    );
  });
  test('rejects unknown kind', () => {
    expect(DeletePathRequestSchema.safeParse({ kind: 'symlink', path: 'a' }).success).toBe(false);
  });
});

describe('DeletePathSuccessSchema', () => {
  test('parses success with deleted names', () => {
    expect(
      DeletePathSuccessSchema.safeParse({ deletedDocNames: ['a', 'b'], trashEntryId: 'entry-1' })
        .success,
    ).toBe(true);
  });
  test('parses success with empty list', () => {
    expect(
      DeletePathSuccessSchema.safeParse({ deletedDocNames: [], trashEntryId: null }).success,
    ).toBe(true);
  });
});

describe('DeletePathTrashFailureSchema', () => {
  const problem = {
    type: 'urn:openknowledge:error:trash-failed',
    title: 'Delete failed',
    status: 500,
  };
  test.each([
    { deleteOutcome: 'nothing-deleted', deletedDocNames: [] },
    { deleteOutcome: 'deleted-in-trash', deletedDocNames: ['a'], trashEntryId: 'entry-1' },
    { deleteOutcome: 'deleted-not-in-trash', deletedDocNames: ['a'] },
  ])('accepts $deleteOutcome', (body) => {
    expect(DeletePathTrashFailureSchema.safeParse({ ...problem, ...body }).success).toBe(true);
  });
  test.each([
    [
      'an entry id the trash does not hold',
      { deleteOutcome: 'nothing-deleted', deletedDocNames: [], trashEntryId: 'entry-1' },
    ],
    [
      'deleted pages when nothing was deleted',
      { deleteOutcome: 'nothing-deleted', deletedDocNames: ['a'] },
    ],
    [
      'no entry id for an entry in the trash',
      { deleteOutcome: 'deleted-in-trash', deletedDocNames: ['a'] },
    ],
    [
      'an entry id for a delete outside the trash',
      { deleteOutcome: 'deleted-not-in-trash', deletedDocNames: ['a'], trashEntryId: 'entry-1' },
    ],
  ])('rejects %s', (_label, body) => {
    expect(DeletePathTrashFailureSchema.safeParse({ ...problem, ...body }).success).toBe(false);
  });
  const standing = { deleteOutcome: 'deleted-not-in-trash', deletedDocNames: ['a'] };
  test.each([
    ['without a problem status', { type: problem.type, title: problem.title }],
    ['with another problem type', { ...problem, type: 'urn:openknowledge:error:internal' }],
  ])('rejects a body %s', (_label, envelope) => {
    expect(DeletePathTrashFailureSchema.safeParse({ ...envelope, ...standing }).success).toBe(
      false,
    );
  });
  test('keeps extension members', () => {
    const parsed = DeletePathTrashFailureSchema.parse({ ...problem, ...standing, handler: 'x' });
    expect(parsed).toMatchObject({ handler: 'x' });
  });
});

describe('isStandingTrashDelete', () => {
  test.each([
    ['nothing-deleted', false],
    ['deleted-in-trash', true],
    ['deleted-not-in-trash', true],
  ] as const)('%s stands: %s', (outcome, stands) => {
    expect(isStandingTrashDelete(outcome)).toBe(stands);
  });
});

describe('RollbackRequestSchema', () => {
  const validSha = 'a'.repeat(40);
  test('parses a valid rollback', () => {
    expect(RollbackRequestSchema.safeParse({ docName: 'a', version: validSha }).success).toBe(true);
  });
  test('rejects a body without a version', () => {
    expect(RollbackRequestSchema.safeParse({ docName: 'a' }).success).toBe(false);
  });
  test('accepts a non-hex / short / leading-hyphen identifier', () => {
    for (const version of ['not-a-sha', 'abc1234', 'cloud-v1_2026.08~z', '-x']) {
      expect(RollbackRequestSchema.safeParse({ docName: 'a', version }).success).toBe(true);
    }
  });
  test('rejects an empty or URL-unsafe identifier', () => {
    for (const version of ['', 'a/b', 'a b']) {
      expect(RollbackRequestSchema.safeParse({ docName: 'a', version }).success).toBe(false);
    }
  });
  test('rejects non-string summary', () => {
    expect(
      RollbackRequestSchema.safeParse({
        docName: 'a',
        version: validSha,
        summary: 42,
      }).success,
    ).toBe(false);
  });
});

describe('RollbackSuccessSchema', () => {
  test('parses a valid rollback success', () => {
    expect(
      RollbackSuccessSchema.safeParse({
        restoredFrom: 'abcdef0123456789',
        timestamp: '2026-04-30T00:00:00Z',
        warnings: [],
      }).success,
    ).toBe(true);
  });
  test('parses with optional summary', () => {
    expect(
      RollbackSuccessSchema.safeParse({
        restoredFrom: 'abc',
        timestamp: '2026-04-30T00:00:00Z',
        summary: { value: 'Restored to abc', truncatedFrom: null, hint: null },
        warnings: [],
      }).success,
    ).toBe(true);
  });
});

describe('takesDocumentImport', () => {
  test.each([
    ['notes.md', 4 * 1024 * 1024, true],
    ['notes.md', 4 * 1024 * 1024 + 1, false],
    ['a.mdx', 10, true],
    ['a.png', 10, false],
    ['config.json', 10, true],
    ['Makefile', 10, true],
    ['flow.mmd', 4 * 1024 * 1024, true],
    ['data.json', 4 * 1024 * 1024 + 1, false],
    ['arch.svg', 10, false],
    ['archive.zip', 10, false],
  ])('%s of %i bytes goes to the page import: %s', (name, size, imported) => {
    expect(takesDocumentImport(name, size)).toBe(imported);
  });
});
