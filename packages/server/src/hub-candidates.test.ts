import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { findHubCandidates } from './hub-candidates.ts';

function makeIndex(paths: string[]): DocumentPath[] {
  return paths.map(storedDocumentPath);
}

describe('findHubCandidates', () => {
  test('finds a sibling INDEX.md', () => {
    const index = makeIndex(['reports/r1/INDEX.md', 'reports/r1/foo.md', 'reports/r1/bar.md']);
    expect(findHubCandidates(storedDocumentPath('reports/r1/foo.md'), index)).toEqual([
      'reports/r1/INDEX.md',
    ]);
  });

  test('finds folder-name-match as hub', () => {
    const index = makeIndex(['reports/r1/r1.mdx', 'reports/r1/evidence.md']);
    expect(findHubCandidates(storedDocumentPath('reports/r1/evidence.md'), index)).toEqual([
      'reports/r1/r1.mdx',
    ]);
  });

  test('walks upward when no hub in immediate folder', () => {
    const index = makeIndex([
      'reports/r1/evidence/a.md',
      'reports/r1/evidence/b.md',
      'reports/r1/INDEX.md',
    ]);
    expect(findHubCandidates(storedDocumentPath('reports/r1/evidence/a.md'), index)).toEqual([
      'reports/r1/INDEX.md',
    ]);
  });

  test('prefers nearest hub over ancestor hub', () => {
    const index = makeIndex([
      'reports/r1/INDEX.md',
      'reports/r1/evidence/REPORT.md',
      'reports/r1/evidence/a.md',
    ]);
    const result = findHubCandidates(storedDocumentPath('reports/r1/evidence/a.md'), index);
    expect(result[0]).toBe('reports/r1/evidence/REPORT.md');
    expect(result).toContain('reports/r1/INDEX.md');
  });

  test('caps at 3 candidates', () => {
    const index = makeIndex([
      'reports/r1/INDEX.md',
      'reports/r1/README.md',
      'reports/r1/REPORT.md',
      'reports/r1/SPEC.md',
      'reports/r1/r1.md',
      'reports/r1/foo.md',
    ]);
    const result = findHubCandidates(storedDocumentPath('reports/r1/foo.md'), index);
    expect(result.length).toBe(3);
    expect(result).toEqual(['reports/r1/INDEX.md', 'reports/r1/README.md', 'reports/r1/REPORT.md']);
  });

  test('matches case-insensitively on hub basenames', () => {
    const index = makeIndex(['reports/r1/readme.md', 'reports/r1/foo.md']);
    expect(findHubCandidates(storedDocumentPath('reports/r1/foo.md'), index)).toEqual([
      'reports/r1/readme.md',
    ]);
  });

  test('returns empty when no hub exists anywhere', () => {
    const index = makeIndex(['reports/r1/foo.md', 'reports/r1/bar.md']);
    expect(findHubCandidates(storedDocumentPath('reports/r1/foo.md'), index)).toEqual([]);
  });

  test('excludes the target doc itself', () => {
    const index = makeIndex(['reports/r1/INDEX.md']);
    expect(findHubCandidates(storedDocumentPath('reports/r1/INDEX.md'), index)).toEqual([]);
  });

  test('finds root-level README for a doc at root', () => {
    const index = makeIndex(['README.md', 'foo.md']);
    expect(findHubCandidates(storedDocumentPath('foo.md'), index)).toEqual(['README.md']);
  });

  test('finds root-level README for a deep doc after walking up', () => {
    const index = makeIndex(['README.md', 'a/b/c/d.md']);
    expect(findHubCandidates(storedDocumentPath('a/b/c/d.md'), index)).toEqual(['README.md']);
  });

  test('no folder-name-match at content root (empty folder has no basename)', () => {
    const index = makeIndex(['foo.md', 'bar.md']);
    expect(findHubCandidates(storedDocumentPath('foo.md'), index)).toEqual([]);
  });
});
