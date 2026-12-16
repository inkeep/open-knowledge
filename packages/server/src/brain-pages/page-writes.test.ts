import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { boundFolderIdentityForTest } from '../folder-sync/bound-folder-identity.test-helper.ts';
import { uploadedAsset } from '../mcp/brain/tools/uploaded-asset.test-helper.ts';
import { operationError } from '../public-api/operations.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type { DocExecutableRequest } from '../storage/providers.ts';
import type { PageWrite } from './context.ts';
import { createBrainDocument, createBrainFolder, createBrainPage } from './create.ts';
import { deleteBrainPath } from './delete.ts';
import { type ImportedFileUpload, importBrainDocument } from './import.ts';

function page(application: Partial<BrainApplication>): PageWrite {
  return {
    application: { signal: () => {}, ...application } as BrainApplication,
    attribution: { actor: 'person', session: 's', summary: undefined },
    writerKey: 'person',
    requestId: 'request-1',
  };
}

function mapped(error: unknown) {
  const factory = vi.fn((options: object) => options);
  return operationError(
    {
      BAD_REQUEST: factory,
      NOT_FOUND: factory,
      DOC_ALREADY_EXISTS: factory,
      NOT_IMPLEMENTED: factory,
      SERVICE_UNAVAILABLE: factory,
    } as never,
    error,
  );
}

describe('page write refusals', () => {
  test.each([
    { path: 'planning .md', docName: 'planning .md' },
    { path: '.private.md', docName: '.private.md' },
    { path: 'notes..v2.md', docName: 'notes..v2.md' },
    { path: 'notes/plan.md', docName: 'notes/plan.md' },
    { path: 'notes/plan.mdx', docName: 'notes/plan.mdx' },
    { path: 'scripts/run.sh', docName: 'scripts/run.sh' },
  ])('an imported document returns its exact catalog path for $path', async (expected) => {
    const id = parseDocId('created');
    const created = vi.fn(async (path: DocumentPath) => ({ ok: true as const, id, path }));
    const result = await importBrainDocument(
      page({
        createDocumentWithContent: created,
        docRegistry: {
          resolvePath: () => ({ ok: false as const, reason: 'not-found' as const }),
          pathForId: () => undefined,
        } as unknown as BrainApplication['docRegistry'],
      }),
      { path: expected.path, bytes: new TextEncoder().encode('# Plan\n') },
      undefined,
    );

    expect(result).toEqual({
      kind: 'page',
      id,
      ...expected,
      deduped: false,
    });
  });

  test.each([
    {
      path: 'src/app.ts',
      bytes: new TextEncoder().encode('export {}\n'),
      catalogPath: 'src/app.ts.md',
      storedFileReason: 'page_collision' as const,
    },
    {
      path: 'notes/large.txt',
      bytes: new Uint8Array(512 * 1024 + 1),
      storedFileReason: 'over_edit_limit' as const,
    },
    {
      path: 'notes/legacy.txt',
      bytes: Uint8Array.of(0xe9),
      storedFileReason: 'not_utf8' as const,
    },
    {
      path: '.agents/skills/demo/scripts/run.py',
      bytes: Uint8Array.of(0x23, 0xe9, 0x0a),
      catalogPath: '.agents/skills/demo/SKILL.md',
      storedFileReason: 'not_utf8' as const,
    },
  ])('an imported stored file reports $storedFileReason for $path', async (input) => {
    const upload: ImportedFileUpload = vi.fn(async () => ({
      kind: 'uploaded' as const,
      asset: uploadedAsset({ id: `asset-${input.storedFileReason}`, path: input.path }),
      deduped: false,
    }));
    const result = await importBrainDocument(
      page({
        docRegistry: {
          resolvePath: (path: string) =>
            path === input.catalogPath
              ? { ok: true as const, id: 'catalog-document' }
              : { ok: false as const, reason: 'not-found' as const },
          pathForId: (id: string) => (id === 'catalog-document' ? input.catalogPath : undefined),
        } as unknown as BrainApplication['docRegistry'],
      }),
      { path: input.path, bytes: input.bytes },
      upload,
    );

    expect(result).toEqual({
      kind: 'file',
      asset: uploadedAsset({ id: `asset-${input.storedFileReason}`, path: input.path }),
      storedFileReason: input.storedFileReason,
      deduped: false,
    });
  });

  test.each([
    { bytes: new TextEncoder().encode('export {}\n'), reason: 'retained_as_asset' },
    { bytes: new Uint8Array(512 * 1024 + 1), reason: 'over_edit_limit' },
    { bytes: new Uint8Array(9000).fill(0x61).fill(0xff, -1), reason: 'not_utf8' },
  ])('a numbered file import reports $reason for the assigned path', async ({ bytes, reason }) => {
    const upload: ImportedFileUpload = vi.fn(async () => ({
      kind: 'uploaded' as const,
      asset: uploadedAsset({ id: 'asset-app', path: 'src/app-1.ts' }),
      deduped: false,
    }));
    const result = await importBrainDocument(
      page({
        docRegistry: {
          resolvePath: (path: string) =>
            path === 'src/app.ts.md'
              ? { ok: true as const, id: 'page-app' }
              : { ok: false as const, reason: 'not-found' as const },
          pathForId: (id: string) => (id === 'page-app' ? 'src/app.ts.md' : undefined),
        } as unknown as BrainApplication['docRegistry'],
      }),
      { path: 'src/app.ts', bytes },
      upload,
    );

    expect(result).toEqual({
      kind: 'file',
      asset: uploadedAsset({ id: 'asset-app', path: 'src/app-1.ts' }),
      storedFileReason: reason,
      deduped: false,
    });
  });

  test('matching bytes from a replacement during the read cannot confirm reuse', async () => {
    let current = parseDocId('original');
    const next = parseDocId('numbered');
    const result = await importBrainDocument(
      page({
        createDocumentWithContent: async (path) =>
          path === 'plan.md' ? { ok: false, reason: 'duplicate' } : { ok: true, path, id: next },
        docRegistry: { idForPath: () => current } as BrainApplication['docRegistry'],
        documentReadService: {
          readDoc: async () => {
            current = parseDocId('replacement');
            return { ok: true, content: 'Plan', docExt: '.md', lifecycle: null };
          },
        } as BrainApplication['documentReadService'],
      }),
      { path: 'plan.md', bytes: new TextEncoder().encode('Plan') },
      undefined,
    );
    expect(result).toMatchObject({ kind: 'page', path: 'plan-1.md', id: next, deduped: false });
  });

  test('reuse keeps the verified page ID when a receipt displaces its name', async () => {
    const id = parseDocId('original');
    let current = id;
    const result = await importBrainDocument(
      page({
        createDocumentWithContent: async () => ({ ok: false, reason: 'duplicate' }),
        docRegistry: { idForPath: () => current } as BrainApplication['docRegistry'],
        documentReadService: {
          readDoc: async () => ({ ok: true, content: 'Plan', docExt: '.md', lifecycle: null }),
        } as BrainApplication['documentReadService'],
      }),
      { path: 'plan.md', bytes: new TextEncoder().encode('Plan'), request: { requestId: 'req' } },
      undefined,
      async () => {
        current = parseDocId('replacement');
        return undefined;
      },
    );
    expect(current).not.toBe(id);
    expect(result).toMatchObject({ kind: 'page', id, deduped: true });
  });

  test('an import numbers an exact link encountered at write time', async () => {
    const result = await importBrainDocument(
      page({
        createDocumentWithContent: async (path) =>
          path === 'alias.md'
            ? { ok: false, reason: 'case-clash', clashesWith: 'alias.md' }
            : { ok: true, id: parseDocId('numbered-alias'), path },
        docRegistry: {} as BrainApplication['docRegistry'],
      }),
      { path: 'alias.md', bytes: new TextEncoder().encode('# Notes') },
      undefined,
    );
    expect(result).toMatchObject({ kind: 'page', path: 'alias-1.md' });
  });

  test('a name refused by the catalog during import suggests another destination', async () => {
    const result = importBrainDocument(
      page({
        createDocumentWithContent: async () => ({ ok: false, reason: 'invalid-name' }),
        docRegistry: {} as BrainApplication['docRegistry'],
      }),
      { path: 'note.md', bytes: new TextEncoder().encode('# Notes') },
      undefined,
    );
    await expect(result).rejects.toMatchObject({
      problem: { status: 400, title: 'Choose a different name or folder for the destination.' },
    });
  });

  test('a blocked parent stops a page import before it tries numbered names', async () => {
    const create = vi.fn(async () => ({ ok: false as const, reason: 'parent-collision' as const }));
    const result = importBrainDocument(
      page({
        createDocumentWithContent: create,
        docRegistry: {} as BrainApplication['docRegistry'],
      }),
      { path: 'file.png/note.md', bytes: new TextEncoder().encode('# Notes') },
      undefined,
    );
    await expect(result).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:not-a-folder' },
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  test('a blocked parent refuses a retained file import with a conflict', async () => {
    const result = importBrainDocument(
      page({ docRegistry: {} as BrainApplication['docRegistry'] }),
      { path: 'blocked.md/child.json', bytes: Uint8Array.of(0xff) },
      async () => ({ kind: 'refused', type: 'urn:openknowledge:error:name-collision' }),
    );
    await expect(result).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:not-a-folder' },
    });
  });

  test('an existing folder is refused the way an existing document is', async () => {
    const folder = await createBrainFolder(
      page({ createFolder: async () => ({ ok: false, reason: 'duplicate' }) }),
      'notes',
    ).catch((error: unknown) => error);
    const document = await createBrainPage(
      page({ createDocument: async () => ({ ok: false, reason: 'duplicate' }) }),
      { path: 'notes/a' },
    ).catch((error: unknown) => error);
    expect(mapped(folder)).toMatchObject({ code: 'DOC_ALREADY_EXISTS' });
    expect(mapped(document)).toMatchObject({ code: 'DOC_ALREADY_EXISTS' });
  });

  test('a dotted markdown path creates the document under its full path', async () => {
    const createDocument = vi.fn(async () => ({ ok: true as const }));
    const created = await createBrainPage(page({ createDocument }), {
      path: 'notes/beta.md.md',
    });
    expect(created).toEqual({ docName: 'notes/beta.md.md' });
    expect(createDocument).toHaveBeenCalledWith('notes/beta.md.md', expect.anything(), undefined);
  });

  test('initial content on an unsupported backend is refused without creating an empty page', async () => {
    const createDocument = vi.fn(async () => ({ ok: true as const }));
    const refusal = await createBrainPage(page({ createDocument }), {
      path: 'notes/a',
      content: '# ignored',
    }).catch((error: unknown) => error);
    expect(mapped(refusal)).toMatchObject({ code: 'NOT_IMPLEMENTED' });
    expect(createDocument).not.toHaveBeenCalled();
  });

  test('creating a text document beside its live page refuses instead of creating a stored file', async () => {
    const createDocument = vi.fn(async () => ({ ok: true as const }));
    const uploadFile: ImportedFileUpload = vi.fn(async () => ({
      kind: 'uploaded' as const,
      asset: uploadedAsset({ id: 'asset-text-sibling', path: 'tools/test.py' }),
      deduped: false,
    }));
    const refusal = await createBrainPage(
      page({
        createDocument,
        docRegistry: {
          resolvePath: (path: string) =>
            path === 'tools/test.py.md'
              ? { ok: true as const, id: 'page-test-py' }
              : { ok: false as const, reason: 'not-found' as const },
          pathForId: (id: string) => (id === 'page-test-py' ? 'tools/test.py.md' : undefined),
        } as unknown as BrainApplication['docRegistry'],
      }),
      { path: 'tools/test.py' },
      uploadFile,
    ).catch((error: unknown) => error);

    expect(mapped(refusal)).toMatchObject({ code: 'DOC_ALREADY_EXISTS' });
    expect(createDocument).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('a strict create stores an empty bare text file under its exact name', async () => {
    const createDocumentWithContent = vi.fn(async (path: DocumentPath) => ({
      ok: true as const,
      id: parseDocId('new-file'),
      path,
    }));
    await createBrainDocument(page({ createDocumentWithContent }), {
      path: 'tools/Makefile',
      content: '',
    });
    expect(createDocumentWithContent).toHaveBeenCalledWith(
      'tools/Makefile',
      expect.anything(),
      '',
      undefined,
    );
  });

  test('the legacy page route can still keep an attachment in the asset store', async () => {
    const uploadFile: ImportedFileUpload = vi.fn(async () => ({
      kind: 'uploaded' as const,
      asset: uploadedAsset({ id: 'asset-archive', path: 'docs/data.bin' }),
      deduped: false,
    }));
    await expect(
      createBrainPage(page({}), { path: 'docs/data.bin', content: 'data' }, uploadFile),
    ).resolves.toEqual({ docName: 'docs/data.bin' });
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  test('creating an ordinary named text document still uses the document store', async () => {
    const createDocument = vi.fn(async () => ({ ok: true as const }));
    const uploadFile: ImportedFileUpload = vi.fn(async () => ({
      kind: 'uploaded' as const,
      asset: uploadedAsset({ id: 'asset-text-document', path: 'tools/new.py' }),
      deduped: false,
    }));

    await expect(
      createBrainPage(
        page({
          createDocument,
          docRegistry: {
            resolvePath: () => ({ ok: false as const, reason: 'not-found' as const }),
            pathForId: () => undefined,
          } as unknown as BrainApplication['docRegistry'],
        }),
        { path: 'tools/new.py' },
        uploadFile,
      ),
    ).resolves.toEqual({ docName: 'tools/new.py' });

    expect(createDocument).toHaveBeenCalledWith(
      'tools/new.py',
      expect.objectContaining({ actor: 'person', session: 's' }),
      undefined,
    );
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('a page with initial content is created only after can_edit is granted, under that authority', async () => {
    const createDocumentWithContent = vi.fn(async () => ({ ok: true as const }));
    const denial = new Error('This action requires can_edit.');
    const refused = await createBrainPage(
      {
        ...page({ createDocumentWithContent }),
        actionAccess: {
          require: async () => {
            throw denial;
          },
        },
      },
      { path: 'notes/a', content: '# Initial\n' },
    ).catch((error: unknown) => error);
    expect(refused).toBe(denial);
    expect(createDocumentWithContent).not.toHaveBeenCalled();

    const authority = { assertCurrent() {} };
    await createBrainPage(
      { ...page({ createDocumentWithContent }), actionAccess: { require: async () => authority } },
      { path: 'notes/a', content: '# Initial\n' },
    );
    expect(createDocumentWithContent).toHaveBeenCalledWith(
      'notes/a.md',
      expect.anything(),
      '# Initial\n',
      authority,
    );
  });

  test('a missing attachment is reported as a missing asset', async () => {
    const refusal = await deleteBrainPath(
      page({
        docRegistry: {
          folderGraph: () => [],
          deleteAssetRecord: async () => ({ ok: false, reason: 'not-found' }),
        } as never,
      }),
      { kind: 'asset', path: 'images/gone.png' },
    ).catch((error: unknown) => error);
    expect(mapped(refusal)).toMatchObject({ data: { resource: 'asset' } });
  });
});

describe('a page created executable', () => {
  test('records who made which document executable through which bound folder', async () => {
    const events: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      error: () => {},
      warn: () => {},
      info: (data) => {
        if ((data as { event?: unknown } | null)?.event === 'document.executable.changed')
          events.push(data);
      },
      debug: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const boundFolder = boundFolderIdentityForTest('binding-a');
    const setExecutable = vi.fn(async (request: DocExecutableRequest) => ({
      ok: true as const,
      name: request.name,
      changed: true,
    }));

    await createBrainPage(
      page({
        createDocument: async () => ({ ok: true as const }),
        docRegistry: { setExecutable } as unknown as BrainApplication['docRegistry'],
      }),
      { path: 'scripts/run.sh', boundFolder },
    );

    expect(setExecutable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'scripts/run.sh', executable: true, boundFolder }),
    );
    expect(events).toEqual([
      {
        event: 'document.executable.changed',
        principalId: 'person',
        bindingId: 'binding-a',
        docName: 'scripts/run.sh',
        executable: true,
      },
    ]);
  });
});

test('a document import kept as a stored file hands the upload the writer the import resolved', async () => {
  const writer = {
    principalId: 'person',
    clientId: 'ok-cli',
    connectionType: 'cli' as const,
    sessionId: 'run-3',
    sessionName: 'nightly',
  };
  const upload: ImportedFileUpload = vi.fn(async () => ({
    kind: 'uploaded' as const,
    asset: uploadedAsset({ id: 'asset-latin', path: 'notes/latin.md' }),
    deduped: false,
  }));
  const write = page({
    docRegistry: {
      resolvePath: () => ({ ok: false as const, reason: 'not-found' as const }),
    } as unknown as BrainApplication['docRegistry'],
  });

  await importBrainDocument(
    { ...write, attribution: { ...write.attribution, writer } },
    { path: 'notes/latin.md', bytes: Uint8Array.of(0x23, 0xe9, 0x0a) },
    upload,
  );

  expect(vi.mocked(upload).mock.calls[0]?.[0].attribution?.writer).toEqual(writer);
});

test.each([
  'meeting:notes.md',
  'what?.md',
  'CON.md',
  'aux/plan.md',
  'notes.md.',
  'folder /x.md',
  'a//b.md',
  'a/./b.md',
  ' leading.md',
  'x\n.md',
])('create, folder and import refuse %j before writing', async (path) => {
  const write = page({ docRegistry: {} as BrainApplication['docRegistry'] });
  const refusal = { problem: { status: 400 } };
  await expect(createBrainPage(write, { path })).rejects.toMatchObject(refusal);
  await expect(createBrainFolder(write, path)).rejects.toMatchObject(refusal);
  await expect(
    importBrainDocument(write, { path, bytes: new Uint8Array() }, undefined),
  ).rejects.toMatchObject(refusal);
});
