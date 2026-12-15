import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { isWithinContentDir, safeContentPath } from './content-path.ts';
import { localDocExtensions } from './local-doc-extensions.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-content-scope-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function markBrain(path: string): void {
  mkdirSync(join(path, '.openknowledge'), { recursive: true });
  writeFileSync(join(path, '.openknowledge', 'config.yml'), '');
}

test('refuses existing and new documents owned by a nested brain', () => {
  const child = join(root, 'child');
  markBrain(root);
  markBrain(child);
  writeFileSync(join(child, 'existing.md'), '# Child\n');
  expect(() => safeContentPath(localDocExtensions, 'child/existing', root)).toThrow(
    /nested brain/i,
  );
  expect(() => safeContentPath(localDocExtensions, 'child/new/deep', root)).toThrow(
    /nested brain/i,
  );
  expect(safeContentPath(localDocExtensions, 'existing', child)).toBe(join(child, 'existing.md'));
});

test('folder metadata does not split project ownership', () => {
  mkdirSync(join(root, 'notes', '.openknowledge'), { recursive: true });
  writeFileSync(join(root, 'notes', '.openknowledge', 'frontmatter.yml'), 'icon: note\n');
  expect(safeContentPath(localDocExtensions, 'notes/new', root)).toBe(
    join(root, 'notes', 'new.md'),
  );
});

test('detects a project marker created after an earlier path resolution', () => {
  expect(safeContentPath(localDocExtensions, 'child/new', root)).toBe(
    join(root, 'child', 'new.md'),
  );
  markBrain(join(root, 'child'));
  expect(() => safeContentPath(localDocExtensions, 'child/new', root)).toThrow(/nested brain/i);
});

test('refuses an alias into a nested project, including a missing destination', () => {
  const child = join(root, 'child');
  markBrain(child);
  writeFileSync(join(child, 'existing.md'), '# Child\n');
  symlinkSync(child, join(root, 'alias'), 'junction');
  symlinkSync(join(child, 'existing.md'), join(root, 'file-alias.md'), 'file');
  expect(() => safeContentPath(localDocExtensions, 'file-alias', root)).toThrow(/nested brain/i);
  expect(() => safeContentPath(localDocExtensions, 'alias/existing', root)).toThrow(
    /nested brain/i,
  );
  expect(() => safeContentPath(localDocExtensions, 'alias/new/deep', root)).toThrow(
    /nested brain/i,
  );
});

test('a symlink to the current brain root does not create a new brain', () => {
  markBrain(root);
  writeFileSync(join(root, 'own.md'), '# Own\n');
  symlinkSync(root, join(root, 'self'), 'junction');
  expect(safeContentPath(localDocExtensions, 'self/own', root)).toBe(join(root, 'self', 'own.md'));
});

describe('safeContentPath', () => {
  const contentDir = '/app/content';

  test('allows simple document names', () => {
    const result = safeContentPath(localDocExtensions, 'test-doc', contentDir);
    expect(result).toBe(resolve(contentDir, 'test-doc.md'));
  });

  test('rejects path traversal with ../', () => {
    expect(() => safeContentPath(localDocExtensions, '../etc/passwd', contentDir)).toThrow(
      'Invalid document name',
    );
  });

  test('rejects absolute path injection', () => {
    expect(() => safeContentPath(localDocExtensions, '/etc/passwd', contentDir)).toThrow(
      'Invalid document name',
    );
  });

  test('rejects traversal to parent directory', () => {
    expect(() => safeContentPath(localDocExtensions, '../../package.json', contentDir)).toThrow(
      'Invalid document name',
    );
  });

  test('allows subdirectory within content', () => {
    const result = safeContentPath(localDocExtensions, 'sub/nested', contentDir);
    expect(result).toBe(resolve(contentDir, 'sub/nested.md'));
  });

  test('preserves document names that already include a supported extension', () => {
    expect(safeContentPath(localDocExtensions, 'sub/nested.md', contentDir)).toBe(
      resolve(contentDir, 'sub/nested.md'),
    );
    expect(safeContentPath(localDocExtensions, 'sub/nested.mdx', contentDir)).toBe(
      resolve(contentDir, 'sub/nested.mdx'),
    );
  });
});

describe('isWithinContentDir', () => {
  test('returns true for path equal to contentDir', () => {
    expect(isWithinContentDir('/app/content', '/app/content')).toBe(true);
  });

  test('returns true for path inside contentDir', () => {
    expect(isWithinContentDir(`/app/content${sep}file.md`, '/app/content')).toBe(true);
  });

  test('returns true for nested path inside contentDir', () => {
    expect(isWithinContentDir(`/app/content${sep}sub${sep}file.md`, '/app/content')).toBe(true);
  });

  test('returns false for path outside contentDir', () => {
    expect(isWithinContentDir('/tmp/outside.md', '/app/content')).toBe(false);
  });

  test('returns false for path that is a prefix but not a child', () => {
    expect(isWithinContentDir('/app/content-extra/file.md', '/app/content')).toBe(false);
  });
});
