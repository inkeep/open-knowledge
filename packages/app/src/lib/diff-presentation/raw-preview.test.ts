import { describe, expect, test } from 'vitest';
import { MAIN_PREVIEW_SCAN_CEILING, RAW_PREVIEW_CEILING } from './protocol';
import { prepareRawPreview } from './raw-preview';

describe('bounded snapshot excerpts', () => {
  test('shows a late change after a long unchanged prefix', () => {
    const prefix = 'unchanged line\n'.repeat(20_000);
    const preview = prepareRawPreview(`${prefix}old value\n`, `${prefix}new value\n`);
    expect(preview.before).toContain('old value');
    expect(preview.after).toContain('new value');
    expect(preview.nearFirstChange).toBe(true);
    expect(preview.truncated).toBe(true);
    expect(preview.before.length).toBeLessThanOrEqual(RAW_PREVIEW_CEILING);
    expect(preview.after.length).toBeLessThanOrEqual(RAW_PREVIEW_CEILING);
  });
  test('keeps insertions and deletions at the document end visible', () => {
    const prefix = 'same\n'.repeat(50_000);
    expect(prepareRawPreview(prefix, `${prefix}inserted`).after).toContain('inserted');
    expect(prepareRawPreview(`${prefix}deleted`, prefix).before).toContain('deleted');
  });
  test('shows complete short snapshots and bounds a large replacement', () => {
    expect(prepareRawPreview('old', 'new')).toEqual({
      before: 'old',
      after: 'new',
      truncated: false,
      nearFirstChange: true,
    });
    const preview = prepareRawPreview('a'.repeat(100_000), 'b'.repeat(100_000));
    expect(preview.before).toHaveLength(RAW_PREVIEW_CEILING);
    expect(preview.after).toHaveLength(RAW_PREVIEW_CEILING);
    expect(preview.truncated).toBe(true);
  });
  test('a finite scan budget uses honest prefix excerpts when a late change is not found', () => {
    const prefix = 'x'.repeat(MAIN_PREVIEW_SCAN_CEILING);
    const preview = prepareRawPreview(`${prefix}old`, `${prefix}new`, MAIN_PREVIEW_SCAN_CEILING);
    expect(preview).toEqual({
      before: 'x'.repeat(RAW_PREVIEW_CEILING),
      after: 'x'.repeat(RAW_PREVIEW_CEILING),
      truncated: true,
      nearFirstChange: false,
    });
  });
  test('does not claim a changed region for identical content', () => {
    expect(prepareRawPreview('same', 'same')).toEqual({
      before: 'same',
      after: 'same',
      truncated: false,
      nearFirstChange: false,
    });
  });
});
