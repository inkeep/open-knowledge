import assert from 'node:assert/strict';
import { capabilityExpectation } from '../types.ts';
import {
  assetBytes,
  conformanceAssetDir,
  refusalOf,
  restartableSource,
  sha256Of,
} from './asset-fixture.ts';

export const aNamedAssetAnswersTheHashOfItsOwnBytes = capabilityExpectation({
  id: 'a-named-asset-answers-the-hash-of-its-own-bytes',
  engages: (profile) => profile.hasAssetHashRead,
  async whenEngaged(ctx) {
    const store = ctx.assetStore;
    const dir = conformanceAssetDir();
    const shared = assetBytes('shared-bytes');
    const other = assetBytes('other-bytes');

    assert.ok(
      store.readSha256 !== undefined,
      'a backend whose profile declares a by-name hash read exposes readSha256',
    );

    for (const [leaf, bytes] of [
      ['first.png', shared],
      ['second.png', shared],
      ['other.png', other],
    ] as const) {
      const put = await store.put(`${dir}/${leaf}`, restartableSource(bytes));
      assert.ok(put.ok, `seeding ${leaf} succeeds, got ${refusalOf(put)}`);
    }

    assert.equal(
      await store.readSha256(`${dir}/second.png`),
      sha256Of(shared),
      'the read answers the hash of the file at that exact name, even when an equal-bytes sibling sorts first',
    );
    assert.equal(
      await store.readSha256(`${dir}/other.png`),
      sha256Of(other),
      'a sibling with other bytes answers its own hash',
    );
    assert.equal(
      await store.readSha256(`${dir}/absent.png`),
      null,
      'an absent name answers null rather than a hash',
    );
    assert.equal(await store.readSha256(dir), null, 'a directory is not an asset and answers null');
    assert.equal(
      await store.readSha256(`${dir}/../escape.png`),
      null,
      'a path that leaves its directory answers null',
    );
  },
  async whenStoodDown(ctx) {
    assert.equal(
      typeof ctx.assetStore.readSha256,
      'undefined',
      'a backend whose profile declares no by-name hash read exposes no readSha256 method',
    );
  },
});
