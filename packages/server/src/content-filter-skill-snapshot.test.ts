import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createContentFilter, createContentFilterAsync } from './content-filter.ts';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));

let contentDir: string;

beforeEach(() => {
  contentDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-skill-snapshot-')));
  mkdirSync(join(contentDir, 'docs/scripts'), { recursive: true });
  writeFileSync(join(contentDir, 'docs/SKILL.md'), '# Instructions');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(contentDir, { recursive: true, force: true });
});

test('a discovery snapshot checks each folder for its SKILL.md once, and the next snapshot sees it removed', () => {
  const files = Array.from({ length: 20 }, (_, index) => `docs/scripts/run-${index}.py`);
  const filter = createContentFilter({
    projectDir: contentDir,
    contentDir,
    includeAssets: false,
    liveIgnoreFiles: true,
  });
  const lstat = fs.lstatSync;
  const probed: string[] = [];
  vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: never) => {
    if (String(path).endsWith('/SKILL.md')) probed.push(String(path));
    return lstat(path, options);
  }) as typeof fs.lstatSync);

  const snapshot = filter.createDiscoverySnapshot();
  expect(files.filter((file) => snapshot.isSkillFolderFile(file))).toEqual(files);
  expect(probed.sort()).toEqual([
    join(contentDir, 'docs/SKILL.md'),
    join(contentDir, 'docs/scripts/SKILL.md'),
  ]);

  expect(filter.isSkillFolderFile(files[1] ?? '')).toBe(true);
  rmSync(join(contentDir, 'docs/SKILL.md'));
  expect(filter.createDiscoverySnapshot().isSkillFolderFile(files[0] ?? '')).toBe(false);
  expect(filter.isSkillFolderFile(files[1] ?? '')).toBe(false);
});

test.each([
  ['the live filter', createContentFilter],
  ['the async filter', createContentFilterAsync],
])(
  'outside a snapshot, %s rejects an ignored file without looking for a SKILL.md',
  async (_, create) => {
    writeFileSync(join(contentDir, '.gitignore'), '*.log\n');
    const filter = await create({
      projectDir: contentDir,
      contentDir,
      includeAssets: false,
      liveIgnoreFiles: true,
    });
    const lstat = fs.lstatSync;
    const probed: string[] = [];
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: never) => {
      if (String(path).endsWith('/SKILL.md')) probed.push(String(path));
      return lstat(path, options);
    }) as typeof fs.lstatSync);

    expect(filter.isSkillFolderFile('docs/scripts/run.log')).toBe(false);
    expect(probed).toEqual([]);
  },
);

test('the async skill check reaches the same verdicts as the sync check, in and out of a snapshot', async () => {
  writeFileSync(join(contentDir, '.gitignore'), '*.log\n');
  mkdirSync(join(contentDir, 'linked/scripts'), { recursive: true });
  symlinkSync(join(contentDir, 'docs/SKILL.md'), join(contentDir, 'linked/SKILL.md'));
  mkdirSync(join(contentDir, 'lower'));
  writeFileSync(join(contentDir, 'lower/skill.md'), '# Instructions');
  const filter = createContentFilter({
    projectDir: contentDir,
    contentDir,
    includeAssets: false,
    liveIgnoreFiles: true,
  });
  const paths = [
    'docs/scripts/run.py',
    'docs/scripts/run.log',
    'linked/scripts/run.py',
    'lower/run.py',
    'plain/run.py',
  ];

  const verdicts = paths.map((path) => filter.isSkillFolderFile(path));
  expect(verdicts).toEqual([true, false, false, false, false]);
  expect(await Promise.all(paths.map((path) => filter.isSkillFolderFileAsync(path)))).toEqual(
    verdicts,
  );
  const snapshot = filter.createDiscoverySnapshot();
  expect(await Promise.all(paths.map((path) => snapshot.isSkillFolderFileAsync(path)))).toEqual(
    verdicts,
  );
});
