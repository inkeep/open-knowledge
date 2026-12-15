import assert from 'node:assert/strict';
import { capabilityExpectation } from '../types.ts';
import { assetBytes, conformanceAssetDir, refusalOf, restartableSource } from './asset-fixture.ts';

export const aDirectoryListingNamesTheSiblingsTheCollisionWalkMustAvoid = capabilityExpectation({
  id: 'a-directory-listing-names-the-siblings-the-collision-walk-must-avoid',
  engages: (profile) => profile.hasAssetNameListing,
  async whenEngaged(ctx) {
    const store = ctx.assetStore;
    const dir = conformanceAssetDir();

    assert.ok(
      store.listNames !== undefined,
      'a backend whose profile declares name listing exposes listNames',
    );

    const absent = await store.listNames(dir);
    assert.deepEqual(absent, [], `a directory with nothing in it lists nothing, got ${absent}`);

    for (const leaf of ['Photo.png', 'report.md']) {
      const put = await store.put(`${dir}/${leaf}`, restartableSource(assetBytes(leaf)));
      assert.ok(put.ok, `seeding ${leaf} succeeds, got ${refusalOf(put)}`);
    }

    const listed = await store.listNames(dir);
    assert.ok(listed !== null, 'a readable directory lists rather than degrading to null');
    assert.deepEqual(
      [...listed].sort(),
      ['Photo.png', 'report.md'],
      'the listing carries every sibling verbatim, of either kind, so the policy fold decides the collision rather than the filesystem',
    );
  },
  async whenStoodDown(ctx) {
    assert.equal(
      typeof ctx.assetStore.listNames,
      'undefined',
      'a backend whose profile declares no name listing exposes no listNames method, so its collision walk reads its own index instead',
    );
  },
});
