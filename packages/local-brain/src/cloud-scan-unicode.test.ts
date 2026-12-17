import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { cloudUploadScope, scanFolderForCloud } from './cloud-scan.ts';

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-scan-unicode-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

test('the conversion scan applies .gitignore to canonical and mixed asset spellings', async () => {
  const privateDir = 'privé'.normalize('NFD');
  await mkdir(join(folder, privateDir));
  const rules = 'privé/\nrésumé.bin\n';
  await writeFile(join(folder, '.gitignore'), rules);
  await writeFile(join(folder, privateDir, 'secret.bin'), '');
  await writeFile(join(folder, 'résumé.bin'), '');
  await writeFile(join(folder, 'public.bin'), '');
  const scope = cloudUploadScope(folder, { projectDir: folder });
  expect(scope.isDirExcluded(privateDir)).toBe(true);
  expect(scope.route(`${privateDir}/secret.bin`).route).toBe('out-of-scope');
  expect(scope.route('résumé.bin').route).toBe('out-of-scope');

  const scan = await scanFolderForCloud(folder, {
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    projectDir: folder,
  });
  expect(scan.documents).toEqual(['.gitignore']);
  expect(scan.attachments).toEqual([{ relPath: 'public.bin', size: 0 }]);
});

test.each(['NFC', 'NFD'] as const)(
  'the conversion scan preserves %s same-spelling exceptions for documents and assets',
  async (form) => {
    const name = 'résumé'.normalize(form);
    const rules = `*.pdf\n!${name}.pdf\n*.md\n!${name}.md\n`;
    await writeFile(join(folder, '.gitignore'), rules);
    await writeFile(join(folder, `${name}.pdf`), '%PDF-1.7\n');
    await writeFile(join(folder, `${name}.md`), '# Public\n');
    await writeFile(join(folder, 'private.pdf'), '%PDF-1.7\n');
    await writeFile(join(folder, 'private.md'), '# Private\n');

    const scan = await scanFolderForCloud(folder, {
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
      projectDir: folder,
    });
    expect(scan.documents).toEqual(['.gitignore', `${name}.md`]);
    expect(scan.attachments).toEqual([{ relPath: `${name}.pdf`, size: 9 }]);
  },
);
