import assert from 'node:assert/strict';
import { capabilityExpectation } from '../types.ts';
import {
  assetBytes,
  conformanceAssetDir,
  refusalOf,
  restartableSource,
  sha256Of,
} from './asset-fixture.ts';

const DUPLICATE_MARKER = 'duplicate-me';
const UNRELATED_MARKER = 'nothing-like-it';

export const sameBytesInADirectoryAreFoundAsADuplicate = capabilityExpectation({
  id: 'same-bytes-in-a-directory-are-found-as-a-duplicate',
  engages: (profile) => profile.hasAssetDedup,
  async whenEngaged(ctx) {
    const store = ctx.assetStore;
    const dir = conformanceAssetDir();
    const bytes = assetBytes(DUPLICATE_MARKER);
    const casLeaf = `sha256-${sha256Of(bytes)}.png`;

    const seeded = await store.put(`${dir}/${casLeaf}`, restartableSource(bytes));
    assert.ok(seeded.ok, `seeding the dedup candidate succeeds, got ${refusalOf(seeded)}`);

    assert.ok(
      store.findDuplicate !== undefined,
      'a backend whose profile declares dedup exposes findDuplicate',
    );

    const hit = await store.findDuplicate(dir, {
      byteLength: bytes.byteLength,
      sha256: sha256Of(bytes),
    });
    assert.equal(hit, casLeaf, `the same bytes resolve to the stored sibling, got ${hit}`);

    const unrelated = assetBytes(UNRELATED_MARKER);
    assert.equal(
      unrelated.byteLength,
      bytes.byteLength,
      'the miss candidate is the same size, so only the hash can separate them',
    );
    const miss = await store.findDuplicate(dir, {
      byteLength: unrelated.byteLength,
      sha256: sha256Of(unrelated),
    });
    assert.equal(miss, null, `bytes with no stored sibling resolve to null, got ${miss}`);
  },
  async whenStoodDown(ctx) {
    const store = ctx.assetStore;
    assert.equal(
      typeof store.findDuplicate,
      'undefined',
      'a backend whose profile declares no dedup exposes no findDuplicate method',
    );

    const dir = conformanceAssetDir();
    const bytes = assetBytes(DUPLICATE_MARKER);

    const original = await store.put(`${dir}/original.png`, restartableSource(bytes));
    assert.ok(original.ok, `the first copy lands, got ${refusalOf(original)}`);

    const copy = await store.put(`${dir}/copy.png`, restartableSource(bytes));
    assert.ok(
      copy.ok,
      `without dedup the same bytes land again under a new name, got ${refusalOf(copy)}`,
    );

    assert.equal(
      (await store.head(`${dir}/original.png`))?.byteLength,
      bytes.byteLength,
      'the first copy survives the second write',
    );
    assert.equal(
      (await store.head(`${dir}/copy.png`))?.byteLength,
      bytes.byteLength,
      'the second copy exists in its own right, as a separate object',
    );
  },
});
