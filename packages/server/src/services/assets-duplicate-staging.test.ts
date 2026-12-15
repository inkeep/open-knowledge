import { linkSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LocalAssetStore } from '../storage/local-asset-store.ts';
import { createAssetService } from './assets.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

const mockedLinkSync = vi.mocked(linkSync);

describe('a duplicate whose placement fails leaves no staged copy behind', () => {
  let tmpDir: string;
  let contentDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'asset-duplicate-staging-'));
    contentDir = join(tmpDir, 'content');
    mkdirSync(join(contentDir, 'img'), { recursive: true });
    writeFileSync(join(contentDir, 'img', 'john.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    mockedLinkSync.mockReset();
    await rm(tmpDir, { recursive: true, force: true });
  });

  test('a refused link into place removes every staged file and writes no copy', async () => {
    mockedLinkSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    const uploadStagingDir = join(tmpDir, 'brain', 'local', 'tmp');
    const store = new LocalAssetStore({ contentDir, uploadStagingDir });
    const service = createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => store,
      isPathWithheldFromReads: () => false,
      getAttachmentFolderPath: async () => './',
    });

    const outcome = await service.duplicateAsset('img/john.png');

    expect(mockedLinkSync).toHaveBeenCalled();
    expect(outcome).toEqual({ ok: false, reason: 'storage-readonly' });
    expect(readdirSync(uploadStagingDir)).toEqual([]);
    expect(readdirSync(join(contentDir, 'img'))).toEqual(['john.png']);
  });
});
