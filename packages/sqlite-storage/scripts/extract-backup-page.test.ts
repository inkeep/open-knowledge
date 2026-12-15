import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { appendText, createSealDoc, openSealFixture } from '../src/doclog/seal.test-helper.ts';
import { extractBackupPage } from './extract-backup-page.mjs';

test.for(['notes/draft.md', 'notes/draft.mdx', 'notes/draft.md.md'])(
  'recovers %s held only in the WAL and leaves the backup and newer edits untouched',
  async (path, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'extract-page-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const backup = join(root, 'backup');
    const output = join(root, 'output');
    await mkdir(backup);
    const file = join(backup, 'project.sqlite');
    const fixture = await openSealFixture({ file });
    onTestFinished(() => fixture.close());
    await fixture.db.query('PRAGMA wal_checkpoint(TRUNCATE)');
    const page = await createSealDoc(fixture, storedDocumentPath(path));
    onTestFinished(() => page.source.destroy());
    await appendText(fixture, page, ['# Draft\n', 'Unsynced edit.\n']);
    const bytes = async () =>
      Promise.all((await readdir(backup)).sort().map((name) => readFile(join(backup, name))));
    const before = await bytes();

    await extractBackupPage(backup, path, output);
    const recovered = join(output, 'recovered.md');
    expect(await readFile(recovered, 'utf8')).toBe('# Draft\nUnsynced edit.\n');
    await writeFile(recovered, 'Newer edits');
    await expect(extractBackupPage(backup, path, output)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(recovered, 'utf8')).toBe('Newer edits');
    expect(await bytes()).toEqual(before);
  },
);

test('requires the exact stored page path and an output directory outside the backup', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'extract-page-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const backup = join(root, 'backup');
  await mkdir(backup);
  const fixture = await openSealFixture({ file: join(backup, 'project.sqlite') });
  try {
    const page = await createSealDoc(fixture, storedDocumentPath('draft.md'));
    onTestFinished(() => page.source.destroy());
    await appendText(fixture, page, ['Saved']);
  } finally {
    fixture.close();
  }
  const output = join(root, 'output');
  await expect(extractBackupPage(backup, 'draft.mdx', output)).rejects.toThrow();
  await expect(extractBackupPage(backup, '../draft.md', output)).rejects.toThrow();
  await expect(extractBackupPage(backup, 'draft.md', join(backup, 'output'))).rejects.toThrow();
  expect(await readdir(backup)).toEqual(['project.sqlite']);
  await extractBackupPage(backup, 'draft.md', output);
  expect(await readFile(join(output, 'recovered.md'), 'utf8')).toBe('Saved');
});
