import { parseDiffFromFile } from '@pierre/diffs';
import { describe, expect, test } from 'vitest';
import { prepareSourceDiff } from './prepare-source-diff';
import { SOURCE_INPUT_CEILING, SOURCE_ROW_CEILING } from './protocol';

function numberedLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index}\n`).join('');
}

describe('prepared source comparison', () => {
  test('counts changed lines without counting context and survives structured cloning', () => {
    const result = prepareSourceDiff('same\nold\nend\n', 'same\nnew\nextra\nend\n');
    expect(result?.stat).toEqual({ additions: 2, deletions: 1 });
    expect(structuredClone(result)).toEqual(result);
    expect(result?.fileDiff.additionLines.join('')).toBe('same\nnew\nextra\nend\n');
  });
  test('unchanged content is known zero, including an empty document', () => {
    expect(prepareSourceDiff('same', 'same')?.stat).toEqual({ additions: 0, deletions: 0 });
    expect(prepareSourceDiff('', '')?.stat).toEqual({ additions: 0, deletions: 0 });
  });
  test('bounds both total source bytes and rows before parsing', () => {
    expect(prepareSourceDiff('', 'x'.repeat(SOURCE_INPUT_CEILING + 1))).toBeNull();
    expect(prepareSourceDiff('', '\n'.repeat(SOURCE_ROW_CEILING + 1))).toBeNull();
  });
  test('a document longer than half the row ceiling is compared when its unified rows fit', () => {
    const before = numberedLines('line', SOURCE_ROW_CEILING - 1);
    const after = before.replace('line 3000\n', 'changed\n');
    expect(prepareSourceDiff(before, after)?.stat).toEqual({ additions: 1, deletions: 1 });
    expect(prepareSourceDiff(before, before)?.stat).toEqual({ additions: 0, deletions: 0 });
  });
  test('the row ceiling applies to unified rows, inclusive at the ceiling', () => {
    const changed = 1000;
    const shared = numberedLines('same', SOURCE_ROW_CEILING - 2 * changed);
    expect(
      prepareSourceDiff(
        `${shared}${numberedLines('old', changed)}`,
        `${shared}${numberedLines('new', changed)}`,
      )?.fileDiff.unifiedLineCount,
    ).toBe(SOURCE_ROW_CEILING);
    expect(
      prepareSourceDiff(
        `extra\n${shared}${numberedLines('old', changed)}`,
        `extra\n${shared}${numberedLines('new', changed)}`,
      ),
    ).toBeNull();
  });
  test('a near-total rewrite of a document longer than half the row ceiling is refused', () => {
    const lines = SOURCE_ROW_CEILING / 2 + 100;
    expect(prepareSourceDiff(numberedLines('old', lines), numberedLines('new', lines))).toBeNull();
  });
  test('a pure addition or deletion of thousands of lines is compared', () => {
    const changed = 2500;
    const head = numberedLines('head', 500);
    const tail = numberedLines('tail', 500);
    const block = numberedLines('block', changed);
    expect(prepareSourceDiff('', block)?.stat).toEqual({ additions: changed, deletions: 0 });
    expect(prepareSourceDiff(block, '')?.stat).toEqual({ additions: 0, deletions: changed });
    expect(prepareSourceDiff(`${head}${tail}`, `${head}${block}${tail}`)?.stat).toEqual({
      additions: changed,
      deletions: 0,
    });
    expect(prepareSourceDiff(`${head}${block}${tail}`, `${head}${tail}`)?.stat).toEqual({
      additions: 0,
      deletions: changed,
    });
  });
  test.each([
    ['a\nold\nend', 'a\nnew\nend'],
    ['a\nold\nend\n', 'a\nnew\nend\n'],
    ['a\nb\n', 'a\nb'],
    ['a\nb', 'a\nb\n'],
    ['same\n', 'added\nsame\n'],
    ['removed\nsame', 'same'],
    ['x\nsame\nsame\n', 'y\nsame\nsame\n'],
    ['', 'only\n'],
  ])('matches Pierre file diff hunks for %j to %j', (before, after) => {
    const reference = parseDiffFromFile(
      { name: 'document.md', contents: before, lang: 'text' },
      { name: 'document.md', contents: after, lang: 'text' },
      { context: SOURCE_ROW_CEILING },
      true,
    );
    const result = prepareSourceDiff(before, after);
    expect(result?.fileDiff.hunks).toEqual(reference.hunks);
    expect(result?.fileDiff.unifiedLineCount).toBe(reference.unifiedLineCount);
  });
  test('a short span replaced by a long block is compared', () => {
    const document = numberedLines('line', 1000);
    const block = numberedLines('block', 2500);
    expect(
      prepareSourceDiff('# Title\nTODO\n', `# Title\n${numberedLines('new', 3000)}`)?.stat,
    ).toEqual({
      additions: 3000,
      deletions: 1,
    });
    expect(
      prepareSourceDiff(document, `# Renamed\n${document.slice('line 0\n'.length)}${block}`)?.stat,
    ).toEqual({ additions: 2501, deletions: 1 });
    expect(
      prepareSourceDiff(
        document,
        document.replace(
          numberedLines('line', 510).slice(numberedLines('line', 500).length),
          block,
        ),
      )?.stat,
    ).toEqual({ additions: 2500, deletions: 10 });
    expect(
      prepareSourceDiff(document, `${document.slice('line 0\n'.length)}${block}`)?.stat,
    ).toEqual({ additions: 2500, deletions: 1 });
  });
  test('a rewrite in place is compared within the comparison budget and refused beyond it', () => {
    const head = numberedLines('head', 500);
    const tail = numberedLines('tail', 500);
    expect(
      prepareSourceDiff(
        `${head}${numberedLines('old', 1300)}${tail}`,
        `${head}${numberedLines('new', 1300)}${tail}`,
      )?.stat,
    ).toEqual({ additions: 1300, deletions: 1300 });
    const document = numberedLines('line', 5000);
    const scattered = document
      .split('\n')
      .map((row, index) => (index % 5 === 1 ? `edited ${index}` : row))
      .join('\n');
    expect(prepareSourceDiff(document, scattered)?.stat).toEqual({
      additions: 1000,
      deletions: 1000,
    });
    expect(
      prepareSourceDiff(
        `${head}${numberedLines('old', 1500)}${tail}`,
        `${head}${numberedLines('new', 1500)}${tail}`,
      ),
    ).toBeNull();
    const halves = numberedLines('line', 3000);
    const swapped = `${halves.slice(numberedLines('line', 1500).length)}${numberedLines('line', 1500)}`;
    expect(prepareSourceDiff(halves, swapped)).toBeNull();
  });
});
