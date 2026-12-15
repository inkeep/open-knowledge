import { lstatSync, writeFileSync } from 'node:fs';
import { lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

test('NTFS holds a 255-character file name and answers ENOENT, not ENAMETOOLONG, for a 256-character one', async (ctx) => {
  ctx.skip(
    process.platform !== 'win32',
    'this pins how Windows reports a name too long for NTFS; macOS and Linux answer ENAMETOOLONG',
  );
  const folder = await mkdtemp(join(tmpdir(), 'ok-name-too-long-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const page = join(folder, `${'n'.repeat(250)}.md`);
  writeFileSync(page, '# Long\n');
  const aside = join(folder, 'n'.repeat(256));

  await expect(rename(page, aside)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(lstat(aside)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(lstatSync(page).isFile()).toBe(true);

  const longest = join(folder, 'n'.repeat(255));
  await rename(page, longest);
  expect(lstatSync(longest).isFile()).toBe(true);
});
