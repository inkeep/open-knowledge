import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ConformanceContext, capabilityExpectation } from '../types.ts';
import { pollUntil } from './poll-until.ts';
import { settledRowContaining } from './settled-corpus-row.ts';

async function seededDocument(ctx: ConformanceContext): Promise<string> {
  const doc = await ctx.createDoc();
  const seedMarker = `gen-seed-${randomUUID()}`;
  const seed = await ctx.editDoc(doc, `# Generation\n\n${seedMarker}\n`);
  assert.equal(seed.status, 200, `seeding the document should be 200, got ${seed.status}`);
  await settledRowContaining(ctx, doc, seedMarker);
  return doc;
}

async function rewrite(ctx: ConformanceContext, doc: string): Promise<string> {
  const marker = `gen-${randomUUID()}`;
  const edit = await ctx.editDoc(doc, `# Generation\n\n${marker}\n`);
  assert.equal(edit.status, 200, `rewriting the document should be 200, got ${edit.status}`);
  return marker;
}

export const aContentWriteAdvancesTheContentGeneration = capabilityExpectation({
  id: 'a-content-write-advances-the-content-generation',
  engages: (profile) => profile.advancesContentGeneration,
  async whenEngaged(ctx) {
    const doc = await seededDocument(ctx);
    const before = await ctx.contentGeneration();

    await rewrite(ctx, doc);

    await pollUntil(async () => (await ctx.contentGeneration()) > before);
  },
  async whenStoodDown(ctx) {
    const doc = await seededDocument(ctx);
    const before = await ctx.contentGeneration();

    const marker = await rewrite(ctx, doc);
    await settledRowContaining(ctx, doc, marker);

    assert.equal(
      await ctx.contentGeneration(),
      before,
      'a backend that declares no content generation leaves the counter where it was after a settled write',
    );
  },
});
