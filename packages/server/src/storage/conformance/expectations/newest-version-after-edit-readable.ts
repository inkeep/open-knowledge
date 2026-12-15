import assert from 'node:assert/strict';
import { universalExpectation } from '../types.ts';

function readContent(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const content = (body as { content?: unknown }).content;
  return typeof content === 'string' ? content : null;
}

function readEndedAt(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const endedAt = (body as { endedAt?: unknown }).endedAt;
  return typeof endedAt === 'string' ? endedAt : null;
}

export const newestVersionAfterAnEditIsReadable = universalExpectation({
  id: 'the-newest-listed-version-after-an-edit-reads-back-its-content',
  async run(ctx) {
    const doc = await ctx.createDoc();
    const edited = await ctx.editDoc(doc, '# Edited\n\nversion content\n');
    assert.equal(edited.status, 200, `the edit should succeed, got ${edited.status}`);
    const version = await ctx.newestVersion(doc);
    assert.ok(version !== null, 'the history lists a newest version after the edit');

    const read = await ctx.readVersion(doc, version);
    assert.equal(read.status, 200, `the newest version should read back 200, got ${read.status}`);
    const content = readContent(read.body);
    assert.ok(
      content?.includes('version content'),
      'the newest version reads back the content the edit wrote, not merely something non-empty',
    );
    const endedAt = readEndedAt(read.body);
    assert.ok(
      endedAt !== null && !Number.isNaN(Date.parse(endedAt)),
      'the newest version reads back when its last write was made',
    );
  },
});
