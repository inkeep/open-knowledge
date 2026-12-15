import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { LocalAssetStore } from './local-asset-store.ts';

const staging = vi.hoisted(() => ({ afterCopy: undefined as (() => void) | undefined }));

vi.mock('../fs-traced.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-traced.ts')>();
  return {
    ...actual,
    tracedCopyFile: async (...args: Parameters<typeof actual.tracedCopyFile>) => {
      await actual.tracedCopyFile(...args);
      staging.afterCopy?.();
    },
  };
});

const ORIGINAL = Buffer.from('original bytes');
const REPLACEMENT = Buffer.from('replacement bytes');

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function folderWithAFile() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-replace-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const contentDir = join(root, 'content');
  const uploadStagingDir = join(root, 'staging');
  mkdirSync(contentDir);
  mkdirSync(uploadStagingDir);
  const target = join(contentDir, 'tool.sh');
  writeFileSync(target, ORIGINAL);
  const staged = join(uploadStagingDir, 'upload-staged');
  writeFileSync(staged, REPLACEMENT);
  const store = new LocalAssetStore({ contentDir, uploadStagingDir });
  const replace = (expectedSha256: string) =>
    store.replace(
      'tool.sh',
      {
        kind: 'restartable',
        byteLength: REPLACEMENT.byteLength,
        contentType: 'application/octet-stream',
        sha256: sha256(REPLACEMENT),
        tempPath: staged,
        openStream: () => new Blob([Uint8Array.from(REPLACEMENT)]).stream(),
      },
      expectedSha256,
    );
  return { contentDir, target, replace };
}

test('replacing a file that no longer holds the expected bytes keeps it and leaves no copy beside it', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  writeFileSync(target, 'edited outside');

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(readFileSync(target, 'utf8')).toBe('edited outside');
  expect(readdirSync(contentDir)).toEqual(['tool.sh']);
});

test('replacing a deleted file answers changed instead of creating it again', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  rmSync(target);

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(readdirSync(contentDir)).toEqual([]);
});

test('an edit that lands while the replacement is being copied is kept', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  onTestFinished(() => {
    staging.afterCopy = undefined;
  });
  staging.afterCopy = () => writeFileSync(target, 'edited outside');

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(readFileSync(target, 'utf8')).toBe('edited outside');
  expect(readdirSync(contentDir)).toEqual(['tool.sh']);
});

test('replacing a file a folder of the same name took the place of answers changed', async () => {
  const { contentDir, target, replace } = folderWithAFile();
  rmSync(target);
  mkdirSync(target);

  expect(await replace(sha256(ORIGINAL))).toEqual({ ok: false, reason: 'changed' });
  expect(statSync(target).isDirectory()).toBe(true);
  expect(readdirSync(contentDir)).toEqual(['tool.sh']);
});

test.skipIf(process.platform === 'win32')(
  'a replaced file keeps the permissions it had',
  async () => {
    const { target, replace } = folderWithAFile();
    chmodSync(target, 0o755);

    expect(await replace(sha256(ORIGINAL))).toEqual({ ok: true });
    expect(readFileSync(target)).toEqual(REPLACEMENT);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  },
);
