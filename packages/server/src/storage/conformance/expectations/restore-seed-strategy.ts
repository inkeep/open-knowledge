import assert from 'node:assert/strict';
import { capabilityExpectation } from '../types.ts';

function problemType(body: unknown): unknown {
  return body !== null && typeof body === 'object' ? (body as { type?: unknown }).type : undefined;
}

export const restoreOfUnopenedFollowsSeedStrategy = capabilityExpectation({
  id: 'restoring-an-unopened-document-follows-the-seed-strategy',
  engages: (profile) => profile.seedStrategy === 'store-binary-is-identity',
  async whenEngaged(ctx) {
    const doc = await ctx.createDoc();
    await ctx.editDoc(doc, '# Restore me\n\nstate A\n');
    const version = await ctx.newestVersion(doc);
    assert.ok(version !== null, 'the history lists a version to restore to');

    const res = await ctx.restore(doc, version);
    assert.equal(res.status, 200, `an on-demand restore should succeed, got ${res.status}`);
  },
  async whenStoodDown(ctx) {
    const doc = await ctx.createDoc();
    const version = await ctx.newestVersion(doc);
    assert.ok(version !== null, 'the history lists a version to restore to');

    const res = await ctx.restore(doc, version);
    assert.equal(
      res.status,
      409,
      `restoring an unopened document should be refused, got ${res.status}`,
    );
    assert.equal(
      problemType(res.body),
      'urn:openknowledge:error:document-not-open',
      'the refusal names the unopened document',
    );
  },
});
