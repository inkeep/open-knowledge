import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_BRAIN_MARKER } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createContentFilter } from './content-filter.ts';

const REGULAR_FILE = { regularFile: true };
const PAGE = 'docs/deep/page.md';

let brainDir: string;
let skillDirs: ReadonlySet<string>;

beforeEach(() => {
  brainDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-verdict-snapshot-')));
  execFileSync('git', ['init', '-q', brainDir]);
  mkdirSync(join(brainDir, 'docs/deep'), { recursive: true });
  mkdirSync(join(brainDir, 'custom/demo'), { recursive: true });
  writeFileSync(join(brainDir, PAGE), '# Page');
  skillDirs = new Set();
});

afterEach(() => {
  rmSync(brainDir, { recursive: true, force: true });
});

function liveFilter() {
  return createContentFilter({
    projectDir: brainDir,
    contentDir: brainDir,
    includeAssets: false,
    liveIgnoreFiles: true,
    skillRootPaths: new Set(['custom']),
    inPlaceSkillDirs: skillDirs,
    rescanInPlaceSkillDirs: () => skillDirs,
  });
}

test.each([
  ['the page folder gains a .gitignore', 'docs/deep/.gitignore', 'page.md\n'],
  ['an ancestor folder gains a .gitignore', 'docs/.gitignore', 'deep/page.md\n'],
  ['the root .gitignore names the page', '.gitignore', 'docs/deep/page.md\n'],
  ['the clone exclude file names the page', '.git/info/exclude', 'docs/deep/page.md\n'],
  ['a folder above the page becomes its own project', `docs/${OPENKNOWLEDGE_BRAIN_MARKER}`, ''],
])(
  'a discovery snapshot taken after %s excludes a page earlier snapshots admitted',
  (_, file, text) => {
    const filter = liveFilter();
    expect(filter.createDiscoverySnapshot().isExcluded(PAGE, REGULAR_FILE)).toBe(false);
    expect(filter.createDiscoverySnapshot().isExcluded(PAGE, REGULAR_FILE)).toBe(false);
    mkdirSync(join(brainDir, file, '..'), { recursive: true });
    writeFileSync(join(brainDir, file), text);
    expect(filter.createDiscoverySnapshot().isExcluded(PAGE, REGULAR_FILE)).toBe(true);
  },
);

test('with the content folder inside the project, a discovery snapshot taken after the content folder gains a .gitignore excludes a page earlier snapshots admitted', () => {
  const contentDir = join(brainDir, 'content');
  mkdirSync(join(contentDir, 'docs/deep'), { recursive: true });
  writeFileSync(join(contentDir, PAGE), '# Page');
  const filter = createContentFilter({
    projectDir: brainDir,
    contentDir,
    includeAssets: false,
    liveIgnoreFiles: true,
  });
  expect(filter.createDiscoverySnapshot().isExcluded(PAGE, REGULAR_FILE)).toBe(false);
  expect(filter.createDiscoverySnapshot().isExcluded(PAGE, REGULAR_FILE)).toBe(false);
  writeFileSync(join(contentDir, '.gitignore'), 'docs/deep/page.md\n');
  expect(filter.createDiscoverySnapshot().isExcluded(PAGE, REGULAR_FILE)).toBe(true);
});

test('a discovery snapshot taken after a skill folder becomes in-place admits a page earlier snapshots excluded', () => {
  const page = 'custom/demo/guide.md';
  writeFileSync(join(brainDir, page), '# Guide');
  const filter = liveFilter();
  expect(filter.createDiscoverySnapshot().isExcluded(page, REGULAR_FILE)).toBe(true);
  expect(filter.createDiscoverySnapshot().isExcluded(page, REGULAR_FILE)).toBe(true);
  skillDirs = new Set(['custom/demo']);
  filter.refreshInPlaceSkillDirs();
  expect(filter.createDiscoverySnapshot().isExcluded(page, REGULAR_FILE)).toBe(false);
});

test('a snapshot keeps the verdicts it was taken with while a newer snapshot sees the change', () => {
  const filter = liveFilter();
  const before = filter.createDiscoverySnapshot();
  expect(before.isExcluded(PAGE, REGULAR_FILE)).toBe(false);
  writeFileSync(join(brainDir, 'docs/.gitignore'), 'deep/\n');
  const after = filter.createDiscoverySnapshot();
  expect(after.isExcluded(PAGE, REGULAR_FILE)).toBe(true);
  expect(before.isExcluded(PAGE, REGULAR_FILE)).toBe(false);
  expect(before.isExcluded('docs/deep/other.md', REGULAR_FILE)).toBe(false);
});
