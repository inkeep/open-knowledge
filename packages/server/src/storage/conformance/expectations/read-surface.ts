import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateResourceId, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import { type ConformanceContext, type HttpResult, universalExpectation } from '../types.ts';
import { pollUntil } from './poll-until.ts';

function errorCode(body: unknown): unknown {
  return body !== null && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
}

function missingResource(body: unknown): unknown {
  if (body === null || typeof body !== 'object') return undefined;
  const data = (body as { data?: unknown }).data;
  return data !== null && typeof data === 'object'
    ? (data as { resource?: unknown }).resource
    : undefined;
}

function stringField(body: unknown, key: string): string | null {
  if (body === null || typeof body !== 'object') return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

function contentDocument(body: unknown): unknown {
  return body !== null && typeof body === 'object'
    ? (body as { document?: unknown }).document
    : undefined;
}

function absentPath(): string {
  return `conformance-absent-${randomUUID()}.md`;
}

function assertDocumentNotFound(result: HttpResult, surface: string): void {
  assert.equal(result.status, 404, `${surface} answers 404 when absent, got ${result.status}`);
  assert.equal(errorCode(result.body), 'NOT_FOUND', `the ${surface} 404 is a not-found error`);
  assert.equal(
    missingResource(result.body),
    'document',
    `the ${surface} 404 names the missing document`,
  );
}

async function settledIdOf(ctx: ConformanceContext, path: string): Promise<string> {
  let id: string | undefined;
  await pollUntil(async () => {
    const meta = await ctx.lookupMeta(path);
    if (meta.status !== 200) return false;
    id = stringField(meta.body, 'id') ?? undefined;
    return id !== undefined;
  });
  assert.ok(id, `the metadata lookup of ${path} answers the document ID`);
  return id;
}

export const documentAndMetaAgreeForAReadableDoc = universalExpectation({
  id: 'document-and-meta-agree-for-a-readable-document',
  async run(ctx) {
    const doc = await ctx.createDoc();
    const path = ctx.pathOf(doc);
    const marker = `readable-${randomUUID()}`;
    const edit = await ctx.editDoc(doc, `# Present\n\n${marker}\n`);
    assert.equal(edit.status, 200, `seeding the document should be 200, got ${edit.status}`);

    const read = await ctx.readContent(path);
    assert.equal(read.status, 200, `a readable document reads back 200, got ${read.status}`);
    assert.ok(
      stringField(read.body, 'content')?.includes(marker),
      'the content route returns the document body, not merely something non-empty',
    );
    const document = contentDocument(read.body);
    assert.equal(stringField(document, 'path'), path, 'the content read echoes the full path');
    const id = stringField(document, 'id');
    assert.ok(id !== null && id.length > 0, 'the content read names the document ID');

    const meta = await ctx.lookupMeta(path);
    assert.equal(meta.status, 200, `meta of a readable document is 200, got ${meta.status}`);
    assert.equal(stringField(meta.body, 'id'), id, 'meta and content name the same document');
    assert.equal(stringField(meta.body, 'path'), path, 'meta echoes the full path');
    assert.equal(
      stringField(meta.body, 'documentType'),
      'markdown',
      'meta classifies a page as markdown',
    );

    const metaById = await ctx.readMeta(id);
    assert.equal(metaById.status, 200, `meta by ID is 200, got ${metaById.status}`);
    assert.deepEqual(metaById.body, meta.body, 'meta by ID and by path give the same answer');

    const readById = await ctx.readContentById(id);
    assert.equal(readById.status, 200, `content by ID is 200, got ${readById.status}`);
    assert.deepEqual(readById.body, read.body, 'content by ID and by path give the same answer');
  },
});

export const absentNameIsNotFoundOnBothReadSurfaces = universalExpectation({
  id: 'an-absent-name-is-not-found-on-both-read-surfaces',
  async run(ctx) {
    const path = absentPath();
    assertDocumentNotFound(await ctx.readContent(path), 'the content lookup');
    assertDocumentNotFound(await ctx.lookupMeta(path), 'the metadata lookup');

    const id = generateResourceId('document');
    assertDocumentNotFound(await ctx.readContentById(id), 'the content read by ID');
    assertDocumentNotFound(await ctx.readMeta(id), 'the metadata read by ID');
  },
});

export const anEmptyBodyReadsAsPresentNotAbsent = universalExpectation({
  id: 'an-empty-body-document-reads-as-present-not-absent',
  async run(ctx) {
    const doc = await ctx.createDoc();
    const edit = await ctx.editDoc(doc, '');
    assert.equal(edit.status, 200, `clearing the body should be 200, got ${edit.status}`);

    const read = await ctx.readContent(ctx.pathOf(doc));
    assert.equal(read.status, 200, `an empty-body document is present (200), got ${read.status}`);
    assert.equal(
      stringField(read.body, 'content'),
      '',
      'the empty body reads back the empty string',
    );

    const absent = await ctx.readContent(absentPath());
    assert.equal(absent.status, 404, 'an absent path stays a 404, distinguishable from empty');
  },
});

export const readingMetadataDoesNotMaterializeADocument = universalExpectation({
  id: 'reading-metadata-does-not-materialize-a-document',
  async run(ctx) {
    const doc = await ctx.createDoc();
    assert.equal(await ctx.isDocLoaded(doc), false, 'creating a document materializes nothing');

    const id = await settledIdOf(ctx, ctx.pathOf(doc));
    assert.equal(
      await ctx.isDocLoaded(doc),
      false,
      'looking metadata up by path resolves existence without loading the document',
    );

    const meta = await ctx.readMeta(id);
    assert.equal(meta.status, 200, `meta by ID is 200, got ${meta.status}`);
    assert.equal(
      await ctx.isDocLoaded(doc),
      false,
      'reading metadata by ID resolves existence without loading the document',
    );
  },
});

export const aReservedNameIsRejectedOnBothReadSurfaces = universalExpectation({
  id: 'a-reserved-name-is-rejected-on-both-read-surfaces',
  async run(ctx) {
    const reserved = ctx.pathOf(SYSTEM_DOC_NAME);
    const read = await ctx.readContent(reserved);
    assert.equal(
      read.status,
      400,
      `a reserved path is rejected on the content route, got ${read.status}`,
    );
    assert.equal(
      errorCode(read.body),
      'RESERVED_DOC_NAME',
      'the content route names the reserved path',
    );

    const meta = await ctx.lookupMeta(reserved);
    assert.equal(
      meta.status,
      400,
      `a reserved path is rejected on the meta route, got ${meta.status}`,
    );
    assert.equal(
      errorCode(meta.body),
      'RESERVED_DOC_NAME',
      'the meta route names the reserved path',
    );
  },
});

export const anUnloadedRegistryResidentDocumentReadsWithoutLoading = universalExpectation({
  id: 'an-unloaded-registry-resident-document-reads-without-loading',
  async run(ctx) {
    const doc = await ctx.createDoc();
    assert.equal(await ctx.isDocLoaded(doc), false, 'creating a document loads nothing');

    const path = ctx.pathOf(doc);
    const id = await settledIdOf(ctx, path);
    assert.equal(await ctx.isDocLoaded(doc), false, 'existence settles without loading');

    const reads = [
      ['by path', () => ctx.readContent(path)],
      ['by ID', () => ctx.readContentById(id)],
    ] as const;
    for (const [surface, readOnce] of reads) {
      const read = await readOnce();
      assert.equal(
        read.status,
        200,
        `an unloaded registry-resident document reads 200 ${surface}, got ${read.status}`,
      );
      assert.equal(
        typeof stringField(read.body, 'content'),
        'string',
        `the read ${surface} returns the document body from stored bytes`,
      );
      assert.equal(
        await ctx.isDocLoaded(doc),
        false,
        `reading an unloaded document ${surface} does not materialize it`,
      );
    }
  },
});
