import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { LocalAssetStore } from '@inkeep/openknowledge-server';
import type { AssetGetOptions, AssetGetResult } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { assetStoredLeafOf } from '../registry/asset-records.ts';
import { createSqliteDocRegistry } from '../registry/registry.ts';
import { createSlideAssetReader } from './assets.ts';

const imageBytes = Buffer.alloc(1024 * 1024, 7);
const shortenedSize = imageBytes.byteLength / 2;

class StoreShrinkingFilesOnceOpened extends LocalAssetStore {
  readonly announced: number[] = [];
  private readonly root: string;
  constructor(root: string) {
    super({ contentDir: root, uploadStagingDir: root });
    this.root = root;
  }
  override async get(path: string, options?: AssetGetOptions): Promise<AssetGetResult> {
    const result = await super.get(path, options);
    if (result.ok) this.announced.push(result.byteLength);
    truncateSync(join(this.root, path), shortenedSize);
    return result;
  }
}

test('a slide image that shrinks while it is read is refused as an unavailable image', async ({
  onTestFinished,
}) => {
  const contentDir = createTempDirFactory(onTestFinished)('ok-slide-shrinking-image-');
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  const registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  const created = await registry.createAsset({
    folder: '',
    filename: 'diagram.png',
    ext: '.png',
    sha256: createHash('sha256').update(imageBytes).digest('hex'),
    byteLength: imageBytes.byteLength,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'slide-assets-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error(`asset setup failed: ${created.reason}`);
  const storedPath = join(contentDir, assetStoredLeafOf(created.record));
  mkdirSync(dirname(storedPath), { recursive: true });
  writeFileSync(storedPath, imageBytes);
  const store = new StoreShrinkingFilesOnceOpened(contentDir);

  const read = createSlideAssetReader(registry, store)('![Diagram](./diagram.png)', 'deck');
  const refusal = await read.then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(store.announced).toEqual([imageBytes.byteLength]);
  expect(statSync(storedPath).size).toBe(shortenedSize);
  expect(refusal).toBeInstanceOf(SlidePreviewError);
  expect(refusal).toMatchObject({
    message: 'Slide image unavailable',
    diagnostic: { code: 'asset', clearedBy: 'image' },
  });
});
