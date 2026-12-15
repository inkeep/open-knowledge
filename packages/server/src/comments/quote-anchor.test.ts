import { expect, test } from 'vitest';
import { QuarantinedDocumentError } from '../storage/providers.ts';
import { checkAgentCommentTarget, hasUniqueCommentPassage } from './quote-anchor.ts';

test('finds a unique misspelled passage in rendered markdown', () => {
  expect(hasUniqueCommentPassage('The **mispelled** word is here.', 'mispelled', {})).toBe(true);
  expect(hasUniqueCommentPassage('The correct word is here.', 'mispelled', {})).toBe(false);
  expect(
    hasUniqueCommentPassage('The corrected word is here.', 'mispelled', {
      prefix: 'The ',
      suffix: ' word is here',
    }),
  ).toBe(false);
});

test('requires context when the same passage occurs more than once', () => {
  const markdown = 'The mispelled word is here. Another mispelled word follows.';
  expect(hasUniqueCommentPassage(markdown, 'mispelled', {})).toBe(false);
  expect(
    hasUniqueCommentPassage(markdown, 'mispelled', {
      prefix: 'Another ',
      suffix: ' word follows',
    }),
  ).toBe(true);
});

test.each(['clip.mp4', '<video src="clip.mp4" />'])(
  'accepts %s as the quote of a video with no alt text',
  (quote) => {
    expect(hasUniqueCommentPassage('Intro.\n\n<video src="clip.mp4" />\n', quote, {})).toBe(true);
  },
);

test.each([
  ['a quarantined page as a lasting refusal', new QuarantinedDocumentError(), 'quarantined'],
  ['any other read failure as unavailable', new Error('storage hiccup'), 'unavailable'],
] as const)('answers %s', async (_case, failure, expected) => {
  const target = { kind: 'text', quote: 'passage' } as const;
  await expect(
    checkAgentCommentTarget('doc', target, async () => {
      throw failure;
    }),
  ).resolves.toBe(expected);
});
