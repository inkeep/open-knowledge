import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, expect, test } from 'vitest';
import { scanFolderForCloud } from './cloud-scan.ts';

let folder: string | undefined;

afterEach(async () => {
  if (folder !== undefined) await rm(folder, { recursive: true, force: true });
  folder = undefined;
});

test('page siblings keep text files on the attachment lane with case-insensitive page suffixes', async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-cloud-scan-siblings-'));
  await Promise.all([
    writeFile(join(folder, 'test.py'), 'print("text file")\n'),
    writeFile(join(folder, 'test.py.MD'), '# Page\n'),
    writeFile(join(folder, 'Makefile'), 'all:\n\techo file\n'),
    writeFile(join(folder, 'Makefile.MdX'), '# Page\n'),
  ]);

  const scan = await scanFolderForCloud(folder, {
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    projectDir: folder,
  });

  expect(scan.documents).toEqual(['Makefile.MdX', 'test.py.MD']);
  expect(scan.attachments.map(({ relPath }) => relPath)).toEqual(['Makefile', 'test.py']);
  expect(scan.nameCollisions).toEqual([]);
});

test('an ignored Markdown sibling does not suppress an admitted text document', async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-cloud-scan-ignored-sibling-'));
  await Promise.all([
    writeFile(join(folder, '.gitignore'), 'test.py.md\n'),
    writeFile(join(folder, 'test.py'), 'print("text document")\n'),
    writeFile(join(folder, 'test.py.md'), '# Ignored page\n'),
  ]);

  const scan = await scanFolderForCloud(folder, {
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    projectDir: folder,
  });

  expect(scan.documents).toEqual(['.gitignore', 'test.py']);
  expect(scan.attachments).toEqual([]);
  expect(scan.nameCollisions).toEqual([]);
});
