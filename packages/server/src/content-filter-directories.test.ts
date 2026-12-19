import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createIgnoreRepository } from '../../../test-support/ignore-repository.test-helper.ts';
import { createContentFilter, createContentFilterAsync } from './content-filter.ts';
import { createFolderRouteScope } from './folder-route-scope.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'directory-rules-')));
  createIgnoreRepository(root);
  mkdirSync(join(root, 'notes'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test('a directory exception wins over an earlier name match before loading nested rules', async () => {
  writeFileSync(join(root, '.gitignore'), '*\n!*/\n!*.md\n!*.png\n');
  const nested = join(root, 'notes/.gitignore');
  writeFileSync(nested, '/draft.md\n');
  for (const name of ['keep.md', 'draft.md', 'keep.png']) {
    writeFileSync(join(root, 'notes', name), 'fixture');
  }
  const options = {
    projectDir: root,
    contentDir: root,
    includeGitExcludes: false,
  };
  const eager = [createContentFilter(options), await createContentFilterAsync(options)];
  for (const filter of [
    ...eager,
    createContentFilter({ ...options, includeAssets: false, liveIgnoreFiles: true }),
  ]) {
    expect(filter.isDirExcluded('notes')).toBe(false);
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
  }
  const scope = createFolderRouteScope(root, { projectDir: root, liveIgnoreFiles: true });
  expect(scope.isIgnoredByRules('notes', 'dir')).toBe(false);
  expect(scope.isIgnoredByRules('notes', 'file')).toBe(true);

  for (const filter of eager) expect(filter.isExcluded('notes/keep.png')).toBe(false);
  for (const [rules, excluded] of [
    ['/draft.md\n/keep.md\n', true],
    ['/draft.md\n', false],
  ] as const) {
    writeFileSync(nested, rules);
    for (const filter of eager) {
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(filter.isExcluded('notes/keep.png')).toBe(excluded);
    }
  }
});

test.each(['info', 'global'])(
  'a directory excluded by %s gates its own rules until readmitted',
  (source) => {
    const global = join(root, '.git/global-ignore');
    writeFileSync(join(root, '.git/config'), `[core]\nexcludesFile = ${JSON.stringify(global)}\n`);
    const rules = source === 'info' ? join(root, '.git/info/exclude') : global;
    writeFileSync(rules, 'notes/\n');
    const nested = join(root, 'notes/.gitignore');
    writeFileSync(nested, '!/\n');
    const filter = createContentFilter({
      projectDir: root,
      contentDir: root,
      includeAssets: false,
      liveIgnoreFiles: true,
    });
    expect(filter.isExcluded('notes/keep.md')).toBe(true);
    rmSync(nested);
    mkdirSync(nested);
    expect(filter.isExcluded('notes/keep.md')).toBe(true);
    rmSync(nested, { recursive: true });
    writeFileSync(nested, '/draft.md\n');
    writeFileSync(rules, '');
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
    writeFileSync(rules, 'notes/\n');
    expect(filter.isExcluded('notes/keep.md')).toBe(true);
    writeFileSync(join(root, '.gitignore'), '!notes/\n');
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
  },
);

test('disabling the global exclusions file still applies repository rules', async () => {
  writeFileSync(join(root, '.git/config'), `[core]\nexcludesFile = ${JSON.stringify(devNull)}\n`);
  writeFileSync(join(root, '.git/info/exclude'), 'draft.md\n');
  const options = { projectDir: root, contentDir: root, includeAssets: false };
  for (const filter of [
    createContentFilter(options),
    await createContentFilterAsync(options),
    createContentFilter({ ...options, liveIgnoreFiles: true }),
  ]) {
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
  }
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a locked directory withholds its contents without blocking other folders',
  async () => {
    const locked = join(root, 'notes');
    writeFileSync(join(locked, '.gitignore'), 'draft.md\n');
    mkdirSync(join(root, 'open'));
    writeFileSync(join(root, 'open/keep.md'), 'fixture');
    const options = { projectDir: root, contentDir: root, includeGitExcludes: false };
    chmodSync(locked, 0o000);
    const filters = [];
    try {
      filters.push(createContentFilter(options), await createContentFilterAsync(options));
    } finally {
      chmodSync(locked, 0o700);
    }
    for (const filter of filters) {
      expect(filter.isExcluded('open/keep.md')).toBe(false);
      expect(filter.isExcluded('notes/draft.md')).toBe(true);
      expect(filter.isExcluded('notes/keep.md')).toBe(true);
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(filter.isExcluded('notes/draft.md')).toBe(true);
      expect(filter.isExcluded('notes/keep.md')).toBe(false);
    }
  },
);
