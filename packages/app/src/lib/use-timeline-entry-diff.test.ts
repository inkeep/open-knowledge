import { describe, expect, test } from 'vitest';
import { prepareSourceDiff } from './diff-presentation/prepare-source-diff';
import { timelineEntryCacheKey, timelineSnapshots } from './use-timeline-entry-diff';

describe('timelineEntryCacheKey', () => {
  test('composes documentPath and sha with a NUL separator', () => {
    expect(timelineEntryCacheKey('foo', 'abc123')).toBe('foo\u0000abc123');
    expect(timelineEntryCacheKey('docs/page', 'abc123')).toBe('docs/page\u0000abc123');
  });

  test('different docs with the same sha produce different keys', () => {
    expect(timelineEntryCacheKey('foo', 'abc')).not.toBe(timelineEntryCacheKey('bar', 'abc'));
  });
});

describe('timeline snapshots and prepared source comparison', () => {
  test.each([
    ['---\ntitle: a\n---\nhello world', '---\ntitle: b\n---\nhello world'],
    ['', ''],
    ['---\ntitle: old\n---\nbody', '---\ntitle: new\n---\nbody'],
    ['---\nauthor: a\n---\nsame body', '---\nauthor: b\n---\nsame body'],
  ])('property-only edits leave body comparison unchanged', (historical, current) => {
    const pair = timelineSnapshots(historical, current);
    expect(prepareSourceDiff(pair.before, pair.after)?.stat).toEqual({
      additions: 0,
      deletions: 0,
    });
  });
  test('changed body retains full context and correct statistics', () => {
    const result = prepareSourceDiff('line1\nline2\nline3\n', 'line1\nLINE TWO\nline3\n');
    expect(result?.fileDiff.deletionLines).toContain('line2\n');
    expect(result?.fileDiff.additionLines).toContain('LINE TWO\n');
    expect(result?.stat).toEqual({ additions: 1, deletions: 1 });
  });
  test('a body change with unchanged frontmatter keeps only body lines in Source', () => {
    const pair = timelineSnapshots('---\ntitle: t\n---\nold body', '---\ntitle: t\n---\nnew body');
    expect(pair).toEqual({
      before: 'old body',
      after: 'new body',
      properties: { changes: [], unparseable: null },
    });
    expect(prepareSourceDiff(pair.before, pair.after)?.stat).toEqual({
      additions: 1,
      deletions: 1,
    });
  });
  test('a document name does not leak into the hidden source file header', () => {
    expect(prepareSourceDiff('a\n', 'b\n')?.fileDiff.name).toBe('document.md');
  });
  test('handles empty historical against a new file', () => {
    const result = prepareSourceDiff('', 'fresh content\n');
    expect(result?.fileDiff.additionLines).toEqual(['fresh content\n']);
    expect(result?.stat).toEqual({ additions: 1, deletions: 0 });
  });
  test('handles a deleted file', () => {
    const result = prepareSourceDiff('was here\n', '');
    expect(result?.fileDiff.deletionLines).toEqual(['was here\n']);
    expect(result?.stat).toEqual({ additions: 0, deletions: 1 });
  });
});
