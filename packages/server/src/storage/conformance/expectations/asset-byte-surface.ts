import assert from 'node:assert/strict';
import { buffer } from 'node:stream/consumers';
import { universalExpectation } from '../types.ts';
import { assetBytes, conformanceAssetDir, refusalOf, restartableSource } from './asset-fixture.ts';

const SLICE_START = 10;
const SLICE_END = 19;

export const anAssetPutReadsBackTheBytesItStored = universalExpectation({
  id: 'an-asset-put-reads-back-the-bytes-it-stored',
  async run(ctx) {
    const path = `${conformanceAssetDir()}/stored.png`;
    const bytes = assetBytes('round-trip');

    const put = await ctx.assetStore.put(path, restartableSource(bytes));
    assert.ok(put.ok, `putting a fresh asset succeeds, got ${refusalOf(put)}`);

    const got = await ctx.assetStore.get(path);
    assert.ok(got.ok, `reading back a stored asset succeeds, got ${refusalOf(got)}`);
    assert.equal(
      got.byteLength,
      bytes.byteLength,
      `the read reports the stored length, got ${got.byteLength}`,
    );
    assert.equal(got.path, path, `the read reports the path it was asked for, got "${got.path}"`);
    assert.deepStrictEqual(
      await buffer(got.stream),
      Buffer.from(bytes),
      'the read streams back the bytes that were stored, not merely something non-empty',
    );

    const head = await ctx.assetStore.head(path);
    assert.equal(
      head?.byteLength,
      bytes.byteLength,
      `head reports the stored length, got ${head?.byteLength}`,
    );
  },
});

export const aPutAtATakenPathIsRefusedWithoutOverwriting = universalExpectation({
  id: 'a-put-at-a-taken-path-is-refused-without-overwriting',
  async run(ctx) {
    const path = `${conformanceAssetDir()}/taken.png`;
    const first = assetBytes('first-writer');
    const second = assetBytes('second-writer');
    assert.notDeepStrictEqual(
      Buffer.from(first),
      Buffer.from(second),
      'the two writers carry different bytes, so an overwrite would be visible',
    );

    const seeded = await ctx.assetStore.put(path, restartableSource(first));
    assert.ok(seeded.ok, `seeding the contested path succeeds, got ${refusalOf(seeded)}`);

    const collided = await ctx.assetStore.put(path, restartableSource(second));
    assert.ok(!collided.ok, `a put at a taken path is refused, got ${refusalOf(collided)}`);
    assert.equal(
      collided.reason,
      'exists',
      `the refusal names the collision, got "${collided.reason}"`,
    );

    const got = await ctx.assetStore.get(path);
    assert.ok(got.ok, `the contested path still reads, got ${refusalOf(got)}`);
    assert.deepStrictEqual(
      await buffer(got.stream),
      Buffer.from(first),
      'the refused put left the first writer bytes intact',
    );
  },
});

export const deletingAnAssetTwiceSucceedsAndLeavesNothingToHead = universalExpectation({
  id: 'deleting-an-asset-twice-succeeds-and-leaves-nothing-to-head',
  async run(ctx) {
    const path = `${conformanceAssetDir()}/removable.png`;
    const bytes = assetBytes('removable');

    const put = await ctx.assetStore.put(path, restartableSource(bytes));
    assert.ok(put.ok, `seeding the removable asset succeeds, got ${refusalOf(put)}`);
    assert.equal(
      (await ctx.assetStore.head(path))?.byteLength,
      bytes.byteLength,
      'the asset is present before the delete',
    );

    const first = await ctx.assetStore.delete(path);
    assert.ok(first.ok, `deleting a present asset succeeds, got ${refusalOf(first)}`);

    const second = await ctx.assetStore.delete(path);
    assert.ok(second.ok, `deleting an already-absent asset succeeds, got ${refusalOf(second)}`);

    assert.equal(
      await ctx.assetStore.head(path),
      null,
      'nothing remains to head once the asset is deleted',
    );

    const got = await ctx.assetStore.get(path);
    assert.ok(!got.ok, `reading a deleted asset is refused, got ${refusalOf(got)}`);
    assert.equal(got.reason, 'not-found', `the refusal names the absence, got "${got.reason}"`);
  },
});

export const headingAnAbsentAssetReadsAsNull = universalExpectation({
  id: 'heading-an-absent-asset-reads-as-null',
  async run(ctx) {
    const path = `${conformanceAssetDir()}/never-written.png`;
    const head = await ctx.assetStore.head(path);
    assert.equal(
      head,
      null,
      `an absent asset heads as null, not as a zero-length object, got ${JSON.stringify(head)}`,
    );
  },
});

export const aRangedGetAnswersExactlyTheRequestedSlice = universalExpectation({
  id: 'a-ranged-get-answers-exactly-the-requested-slice',
  async run(ctx) {
    const path = `${conformanceAssetDir()}/ranged.png`;
    const bytes = assetBytes('ranged');

    const put = await ctx.assetStore.put(path, restartableSource(bytes));
    assert.ok(put.ok, `seeding the ranged asset succeeds, got ${refusalOf(put)}`);

    const got = await ctx.assetStore.get(path, { range: { start: SLICE_START, end: SLICE_END } });
    assert.ok(got.ok, `a ranged read succeeds, got ${refusalOf(got)}`);
    assert.equal(
      got.byteLength,
      bytes.byteLength,
      `a ranged read reports the total size, not the slice length, got ${got.byteLength}`,
    );

    const slice = await buffer(got.stream);
    assert.equal(
      slice.byteLength,
      SLICE_END - SLICE_START + 1,
      `the slice carries an inclusive end, got ${slice.byteLength}`,
    );
    assert.deepStrictEqual(
      slice,
      Buffer.from(bytes.subarray(SLICE_START, SLICE_END + 1)),
      'the slice carries exactly the requested bytes, at the requested offset',
    );
  },
});
