import { lstatSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { lstatPages } from './page-stat-worker.ts';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-page-stat-worker-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

test('each path gets what lstat reports for it, or the error that lstat raised', async () => {
  await writeFile(join(folder, 'page.md'), '# Page\n');
  await mkdir(join(folder, 'folder.md'));
  await symlink('page.md', join(folder, 'link.md'));
  const paths = ['page.md', 'folder.md', 'link.md', 'missing.md'].map((name) => join(folder, name));

  const [page, directory, link, missing] = (await lstatPages(paths)) ?? [];

  const expected = (path: string, regularFile: boolean) => {
    const stat = lstatSync(path, { bigint: true });
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      nlink: stat.nlink,
      regularFile,
    };
  };
  expect(page).toEqual(expected(paths[0], true));
  expect(directory).toEqual(expected(paths[1], false));
  expect(link).toEqual(expected(paths[2], false));
  expect(missing).toBeInstanceOf(Error);
  expect(missing).toMatchObject({ code: 'ENOENT' });
});

test('requests made one after another each get their own paths back from one worker', async () => {
  const names = Array.from({ length: 40 }, (_, index) => `page-${index}.md`);
  await Promise.all(names.map((name, index) => writeFile(join(folder, name), 'x'.repeat(index))));

  const sizes: unknown[] = [];
  for (const name of names) {
    const [page, missing] =
      (await lstatPages([join(folder, name), join(folder, 'missing.md')])) ?? [];
    sizes.push(page && 'size' in page ? page.size : page);
    expect(missing).toMatchObject({ code: 'ENOENT' });
  }

  expect(sizes).toEqual(names.map((_, index) => BigInt(index)));
});
