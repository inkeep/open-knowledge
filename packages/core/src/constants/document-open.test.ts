import { describe, expect, test } from 'vitest';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  growsPastPageLine,
  pageGrowthLimitDetail,
} from './document-open.ts';

const LINE = 512 * 1024;

describe('the 512 KiB page line', () => {
  test.each([
    { case: 'a write that stays under the line', before: 10, after: LINE - 1, refused: false },
    { case: 'a write that lands exactly on the line', before: 10, after: LINE, refused: false },
    { case: 'a write that crosses the line', before: LINE, after: LINE + 1, refused: true },
    { case: 'a new page over the line', before: 0, after: LINE + 1, refused: true },
    {
      case: 'growth of a page already over the line',
      before: LINE + 5,
      after: LINE + 6,
      refused: true,
    },
    {
      case: 'a same-size rewrite of a page over the line',
      before: LINE + 5,
      after: LINE + 5,
      refused: true,
    },
    {
      case: 'shrinking a page over the line that stays over it',
      before: LINE + 500,
      after: LINE + 1,
      refused: false,
    },
    {
      case: 'shrinking a page over the line below it',
      before: LINE + 500,
      after: 100,
      refused: false,
    },
  ])('$case is refused: $refused', ({ before, after, refused }) => {
    expect(DOCUMENT_OPEN_BYTE_LIMIT).toBe(LINE);
    expect(growsPastPageLine(before, after)).toBe(refused);
  });

  test('the size message names the document size and the line in KiB', () => {
    const detail = pageGrowthLimitDetail(LINE + 1);

    expect(detail).toContain(`${LINE + 1} UTF-8 bytes`);
    expect(detail).toContain('512 KiB document limit');
    expect(detail).toContain('not applied');
    expect(detail).toContain('Move some content to another document without losing text');
    expect(detail).not.toContain('linked pages');
  });

  test('a named JSON document is not described as a page', () => {
    expect(pageGrowthLimitDetail(LINE + 1, LINE, 'config/data.json')).toContain(
      'the document source text of config/data.json',
    );
  });
});
