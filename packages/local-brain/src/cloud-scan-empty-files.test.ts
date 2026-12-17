import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { scanFolderForCloud } from './cloud-scan.ts';

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-scan-empty-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

test('the conversion scan carries empty and non-empty text files as documents and other files as attachments', async () => {
  await mkdir(join(folder, 'nested'));
  await writeFile(join(folder, 'notes.md'), '# Notes\n');
  await writeFile(join(folder, 'blank.md'), '');
  await writeFile(join(folder, 'empty.txt'), '');
  await writeFile(join(folder, 'nested/other.txt'), '');
  await writeFile(join(folder, 'one.txt'), 'x');
  await writeFile(join(folder, '__init__.py'), '');
  await writeFile(join(folder, '.gitkeep'), '');

  const scan = await scanFolderForCloud(folder, {
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    projectDir: folder,
  });

  expect({
    documents: scan.documents,
    attachments: scan.attachments,
    staysLocal: [...scan.tooLarge, ...scan.unstorableNames, ...scan.secrets],
  }).toEqual({
    documents: ['__init__.py', 'blank.md', 'empty.txt', 'nested/other.txt', 'notes.md', 'one.txt'],
    attachments: [{ relPath: '.gitkeep', size: 0 }],
    staysLocal: [],
  });
});
