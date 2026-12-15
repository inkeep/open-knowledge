import assert from 'node:assert/strict';
import { universalExpectation } from '../types.ts';

export const freshDocHistoryIsWellFormed = universalExpectation({
  id: 'fresh-doc-history-is-a-well-formed-listing',
  async run(ctx) {
    const doc = await ctx.createDoc();
    const res = await ctx.listHistory(doc);

    assert.equal(res.status, 200, `a fresh document's history should be 200, got ${res.status}`);
    assert.ok(
      res.body !== null && typeof res.body === 'object',
      'a history listing is a JSON object',
    );
    const listing = res.body as Record<string, unknown>;
    assert.ok(Array.isArray(listing.items), 'a listing carries an items array');
    assert.ok(
      listing.nextCursor === null || typeof listing.nextCursor === 'string',
      'a listing carries a nextCursor string or null',
    );
  },
});
