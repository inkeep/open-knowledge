import { mkdtemp, open, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { describeAttachments, scanFolderForCloud, storedFileVerdict } from './cloud-scan.ts';

const MIB = 1024 * 1024;
const INTAKE_CAP = 20 * MIB;

vi.mock('@inkeep/openknowledge-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core')>()),
  CLOUD_UPLOAD_MAX_ASSET_BYTES: 5 * 1024 * 1024 * 1024,
}));

vi.mock('@inkeep/openknowledge-core/uploads', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-core/uploads')>();
  return {
    ...original,
    CLOUD_UPLOAD_LIMITS: { ...original.CLOUD_UPLOAD_LIMITS, maxSize: 5 * 1024 * 1024 * 1024 },
  };
});

const PNG_HEAD = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-scan-intake-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function sparsePng(name: string, size: number): Promise<string> {
  const path = join(folder, name);
  await writeFile(path, PNG_HEAD);
  await truncate(path, size);
  return path;
}

test('a local file one byte over 20 MiB stays local for its size even when the cloud cap is 5 GiB', async () => {
  const atCap = await sparsePng('at-cap.png', INTAKE_CAP);
  const overCap = await sparsePng('over-cap.png', INTAKE_CAP + 1);

  expect(await storedFileVerdict(atCap, 'at-cap.png', INTAKE_CAP)).toEqual({
    kind: 'asset',
    assetClass: 'png',
  });
  expect(await storedFileVerdict(overCap, 'over-cap.png', INTAKE_CAP + 1)).toEqual({
    kind: 'too-large',
  });

  const scan = await scanFolderForCloud(folder, { projectDir: folder });
  expect({ attachments: scan.attachments, tooLarge: scan.tooLarge }).toEqual({
    attachments: [{ relPath: 'at-cap.png', size: INTAKE_CAP }],
    tooLarge: ['over-cap.png'],
  });
});

test('a file a document could hold is judged past 20 MiB by its bytes, not by its size alone', async () => {
  const page = join(folder, 'over-cap.md');
  await writeFile(page, '# Page\n');
  await truncate(page, INTAKE_CAP + 1);
  const latin1 = join(folder, 'over-cap-latin1.txt');
  await writeFile(
    latin1,
    Buffer.concat([Buffer.alloc(9000, 'a'), Buffer.from('Caf\xe9\n', 'latin1')]),
  );
  await truncate(latin1, INTAKE_CAP + 1);
  const lateInvalid = join(folder, 'over-cap-late.txt');
  await writeFile(lateInvalid, Buffer.alloc(9000, 'a'));
  await truncate(lateInvalid, INTAKE_CAP + 1);
  const handle = await open(lateInvalid, 'r+');
  await handle.write(Buffer.from([0xff]), 0, 1, INTAKE_CAP);
  await handle.close();

  expect(await storedFileVerdict(page, 'over-cap.md', INTAKE_CAP + 1)).toEqual({
    kind: 'document',
  });
  for (const [path, relPath] of [
    [latin1, 'over-cap-latin1.txt'],
    [lateInvalid, 'over-cap-late.txt'],
  ] as const)
    expect(await storedFileVerdict(path, relPath, INTAKE_CAP + 1), relPath).toEqual({
      kind: 'too-large',
    });
});

test('export skips an attachment that grew past 20 MiB even when the cloud cap is 5 GiB', async () => {
  await sparsePng('at-cap.png', INTAKE_CAP);
  await sparsePng('over-cap.png', INTAKE_CAP + 1);

  const described = await describeAttachments(
    folder,
    [{ relPath: 'at-cap.png' }, { relPath: 'over-cap.png' }],
    { projectDir: folder },
  );

  expect(described.map((attachment) => [attachment.relPath, attachment.size])).toEqual([
    ['at-cap.png', INTAKE_CAP],
  ]);
});
