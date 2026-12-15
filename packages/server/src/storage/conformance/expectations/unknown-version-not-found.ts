import assert from 'node:assert/strict';
import { universalExpectation } from '../types.ts';

const UNRESOLVABLE_VERSION = 'conformance-no-such-version-0000';

export const unknownVersionIsNotFound = universalExpectation({
  id: 'an-unknown-version-reads-as-not-found',
  async run(ctx) {
    const doc = await ctx.createDoc();
    const res = await ctx.readVersion(doc, UNRESOLVABLE_VERSION);
    assert.equal(res.status, 404, `an unknown version should read as 404, got ${res.status}`);
  },
});
