import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  createContentFilter,
  createContentFilterAsync,
  NonRegularIgnoreFileError,
} from './content-filter.ts';

let root: string;
let contentDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-live-subfolder-policy-')));
  contentDir = join(root, 'handbook', 'docs');
  mkdirSync(contentDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function filter() {
  return createContentFilter({
    projectDir: root,
    contentDir,
    includeAssets: false,
    includeGitExcludes: false,
    liveIgnoreFiles: true,
  });
}

test('live subfolder admission includes root, intermediate and content-root ignore files', () => {
  writeFileSync(join(root, '.gitignore'), '/handbook/docs/root.md\n');
  writeFileSync(join(root, 'handbook', '.gitignore'), '/docs/intermediate.md\n');
  writeFileSync(join(contentDir, '.gitignore'), '/leaf.md\n');
  const scope = filter();
  expect(scope.isExcluded('control.md')).toBe(false);
  for (const name of ['root.md', 'intermediate.md', 'leaf.md'])
    expect(scope.isExcluded(name)).toBe(true);
});

test('saved parent rules immediately exclude and readmit subfolder paths', () => {
  const scope = filter();
  expect(scope.isExcluded('private.md')).toBe(false);
  writeFileSync(join(root, '.gitignore'), '/handbook/docs/private.md\n');
  expect(scope.isExcluded('private.md')).toBe(true);
  expect(scope.isExcluded('control.md')).toBe(false);
  writeFileSync(join(root, '.gitignore'), '');
  expect(scope.isExcluded('private.md')).toBe(false);
});

test('an unreadable parent rule refuses subfolder admission', () => {
  const scope = filter();
  expect(scope.isExcluded('private.md')).toBe(false);
  mkdirSync(join(root, '.gitignore'));
  expect(() => scope.isExcluded('private.md')).toThrow(NonRegularIgnoreFileError);
});

test('live admission refuses content outside its brain root', () => {
  expect(() =>
    createContentFilter({
      projectDir: contentDir,
      contentDir: root,
      includeAssets: false,
      liveIgnoreFiles: true,
    }),
  ).toThrow(TypeError);
});

test.each(['live', 'sync', 'async'] as const)(
  '%s admission honors root and nested rules for a contained two-dot-prefixed folder',
  async (mode) => {
    contentDir = join(root, '..docs');
    mkdirSync(join(contentDir, 'nested'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '/..docs/private.md\n');
    writeFileSync(join(contentDir, 'nested', '.gitignore'), 'nested-private.md\n');
    const options = {
      projectDir: root,
      contentDir,
      includeAssets: false,
      includeGitExcludes: false,
      liveIgnoreFiles: mode === 'live',
    };
    const scope =
      mode === 'async' ? await createContentFilterAsync(options) : createContentFilter(options);
    expect(scope.isExcluded('control.md')).toBe(false);
    expect(scope.isExcluded('private.md')).toBe(true);
    expect(scope.isExcluded('nested/nested-private.md')).toBe(true);
  },
);
