import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { universalExpectation } from '../types.ts';
import { pollUntil } from './poll-until.ts';
import { settledRowContaining } from './settled-corpus-row.ts';

export const theCorpusReadAnswersWellFormedRowsForLiveDocuments = universalExpectation({
  id: 'the-corpus-read-answers-well-formed-rows-for-live-documents',
  async run(ctx) {
    const doc = await ctx.createDoc();
    const edit = await ctx.editDoc(doc, `# Corpus\n\nbody-${randomUUID()}\n`);
    assert.equal(edit.status, 200, `seeding the document should be 200, got ${edit.status}`);

    await pollUntil(async () => (await ctx.lookupMeta(ctx.pathOf(doc))).status === 200);

    const heads = await ctx.readStoredHeads();

    assert.equal(
      new Set(heads.map((head) => head.name)).size,
      heads.length,
      'the corpus carries at most one row per document name',
    );

    for (const head of heads) {
      assert.ok(head.name.length > 0, 'every row names a document');
      assert.equal(
        typeof head.content,
        'string',
        `the row for ${head.name} carries its body as a string, so empty is a body and not an absence`,
      );
      assert.ok(
        head.changeKey.length > 0,
        `the row for ${head.name} carries a change key a consumer can cache against`,
      );
    }

    for (const head of heads) {
      const meta = await ctx.lookupMetaOfName(head.name);
      assert.equal(
        meta.status,
        200,
        `the corpus row for ${head.name} names a document the catalog still holds, got ${meta.status}`,
      );
    }
  },
});

export const readingTheCorpusMaterializesNoDocument = universalExpectation({
  id: 'reading-the-corpus-materializes-no-document',
  async run(ctx) {
    const doc = await ctx.createDoc();
    assert.equal(await ctx.isDocLoaded(doc), false, 'creating a document materializes nothing');

    await pollUntil(async () => (await ctx.lookupMeta(ctx.pathOf(doc))).status === 200);
    assert.equal(await ctx.isDocLoaded(doc), false, 'existence settles without loading');

    await ctx.readStoredHeads();

    assert.equal(
      await ctx.isDocLoaded(doc),
      false,
      'reading the whole corpus materializes no document',
    );
  },
});

export const aContentWriteMovesTheCorpusChangeKey = universalExpectation({
  id: 'a-content-write-moves-the-corpus-change-key',
  async run(ctx) {
    const doc = await ctx.createDoc();

    const firstMarker = `first-${randomUUID()}`;
    const first = await ctx.editDoc(doc, `# Keyed\n\n${firstMarker}\n`);
    assert.equal(first.status, 200, `seeding the document should be 200, got ${first.status}`);
    const firstKey = (await settledRowContaining(ctx, doc, firstMarker)).changeKey;

    const secondMarker = `second-${randomUUID()}`;
    const second = await ctx.editDoc(doc, `# Keyed\n\n${secondMarker}\n`);
    assert.equal(second.status, 200, `rewriting the document should be 200, got ${second.status}`);

    const secondRow = await settledRowContaining(ctx, doc, secondMarker);
    assert.notEqual(
      secondRow.changeKey,
      firstKey,
      `the corpus row for ${doc} reports a new change key once its head bytes changed`,
    );
  },
});

export const theCorpusRowCarriesTheSameBytesAsTheStoredHeadRead = universalExpectation({
  id: 'the-corpus-row-carries-the-same-bytes-as-the-stored-head-read',
  async run(ctx) {
    const doc = await ctx.createDoc();

    const marker = `identical-${randomUUID()}`;
    const body = `---\ntitle: Corpus identity\n---\n\n# Identity\n\n${marker}\n`;
    const edit = await ctx.editDoc(doc, body);
    assert.equal(edit.status, 200, `seeding the document should be 200, got ${edit.status}`);

    const row = await settledRowContaining(ctx, doc, marker);

    const stored = await ctx.readStoredHead(doc);
    if (!stored.ok) {
      assert.fail(
        `the stored-head read answers for a document whose bytes the corpus already carries, got ${stored.reason}`,
      );
    }

    assert.equal(
      row.content,
      stored.content,
      `the corpus row and the stored-head read return the same bytes for ${doc}`,
    );

    assert.ok(
      row.content.startsWith('---\n'),
      'the corpus row carries the document verbatim, frontmatter included',
    );
  },
});
