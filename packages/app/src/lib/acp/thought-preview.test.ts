import { expect, test, vi } from 'vitest';
import { thoughtPreview } from './thought-preview.ts';

test('a streaming thought converts only its last paragraph', () => {
  const toPlainText = vi.fn((markdown: string) => markdown);
  const earlier = 'An earlier paragraph. '.repeat(500);

  expect(thoughtPreview(`${earlier}\n\nThe latest words`, true, toPlainText)).toBe(
    'The latest words',
  );
  expect(toPlainText).toHaveBeenCalledTimes(1);
  expect(toPlainText).toHaveBeenCalledWith('The latest words');
});
