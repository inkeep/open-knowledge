import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { FileIndexEntry } from './file-watcher.ts';
import { safeSubdir } from './show-all-walk.ts';

function listDocuments(
  index: ReadonlyMap<string, FileIndexEntry>,
  dir?: string,
): { documentPath: string; size: number; modified: string }[] {
  const documents: { documentPath: string; size: number; modified: string }[] = [];
  for (const [documentPath, entry] of index) {
    if (dir && !documentPath.startsWith(`${dir}/`) && documentPath !== dir) continue;
    documents.push({ documentPath, size: entry.size, modified: entry.modified });
  }
  return documents.sort((a, b) => a.documentPath.localeCompare(b.documentPath));
}

describe('document listing from file index', () => {
  const now = new Date().toISOString();
  const sampleIndex = new Map<string, FileIndexEntry>([
    [
      'README',
      { size: 50, modified: now, canonicalPath: '/test/README.md', inode: '', aliases: [] },
    ],
    [
      'docs/guide',
      { size: 200, modified: now, canonicalPath: '/test/docs/guide.md', inode: '', aliases: [] },
    ],
    [
      'docs/setup',
      { size: 150, modified: now, canonicalPath: '/test/docs/setup.md', inode: '', aliases: [] },
    ],
    [
      'articles/intro',
      {
        size: 100,
        modified: now,
        canonicalPath: '/test/articles/intro.md',
        inode: '',
        aliases: [],
      },
    ],
    [
      'articles/nested/deep',
      {
        size: 80,
        modified: now,
        canonicalPath: '/test/articles/nested/deep.md',
        inode: '',
        aliases: [],
      },
    ],
  ]);

  test('lists all documents from index', () => {
    const docs = listDocuments(sampleIndex);
    expect(docs).toHaveLength(5);
    expect(docs.map((d) => d.documentPath)).toEqual([
      'articles/intro',
      'articles/nested/deep',
      'docs/guide',
      'docs/setup',
      'README',
    ]);
  });

  test('filters by dir prefix', () => {
    const docs = listDocuments(sampleIndex, 'docs');
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.documentPath)).toEqual(['docs/guide', 'docs/setup']);
  });

  test('filters nested dir prefix', () => {
    const docs = listDocuments(sampleIndex, 'articles');
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.documentPath)).toEqual(['articles/intro', 'articles/nested/deep']);
  });

  test('returns empty for non-existent dir prefix', () => {
    const docs = listDocuments(sampleIndex, 'nonexistent');
    expect(docs).toHaveLength(0);
  });

  test('returns empty for empty index', () => {
    const docs = listDocuments(new Map());
    expect(docs).toHaveLength(0);
  });

  test('preserves size and modified in response', () => {
    const docs = listDocuments(sampleIndex);
    const readme = docs.find((d) => d.documentPath === 'README');
    expect(readme).toBeTruthy();
    expect(readme?.size).toBe(50);
    expect(readme?.modified).toBe(now);
  });

  test('results are sorted alphabetically by documentPath', () => {
    const docs = listDocuments(sampleIndex);
    for (let i = 1; i < docs.length; i++) {
      expect(docs[i].documentPath.localeCompare(docs[i - 1].documentPath)).toBeGreaterThanOrEqual(
        0,
      );
    }
  });
});

describe('safeSubdir', () => {
  test('resolves valid subdirectory', () => {
    const result = safeSubdir('/base/dir', 'sub');
    expect(result).toBe('/base/dir/sub');
  });

  test('rejects traversal attempt', () => {
    expect(() => safeSubdir('/base/dir', '../escape')).toThrow('Invalid directory');
  });

  test('allows identity (empty-ish path)', () => {
    const result = safeSubdir('/base/dir', '.');
    expect(result).toBe('/base/dir');
  });

  const baseDir = '/home/user/content';

  test('resolves nested subdirectories', () => {
    expect(safeSubdir(baseDir, 'notes/meetings')).toBe(resolve(baseDir, 'notes/meetings'));
  });

  test('allows the base directory itself (empty string)', () => {
    expect(safeSubdir(baseDir, '')).toBe(baseDir);
  });

  test('rejects path traversal with ..', () => {
    expect(() => safeSubdir(baseDir, '..')).toThrow('Invalid directory');
  });

  test('rejects traversal via nested ../..', () => {
    expect(() => safeSubdir(baseDir, 'sub/../../..')).toThrow('Invalid directory');
  });

  test('rejects absolute paths outside base', () => {
    expect(() => safeSubdir(baseDir, '/etc/passwd')).toThrow('Invalid directory');
  });
});
