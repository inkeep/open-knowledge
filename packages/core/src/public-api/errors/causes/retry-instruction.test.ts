import { describe, expect, it } from 'vitest';
import { errorMeaning } from '../../openapi-document-builders.ts';
import { CAUSES } from './index.ts';

const RETRY_ADVICE =
  /\bretr(?:y|ies|ied|ying)\b|\btry(?:ing)? again\b|Retry-After|\brepeat\b|\bsend it again\b/i;

const INSTRUCTION_BY_RETRYABLE = {
  true: 'Retry the same request after the delay in `Retry-After`.',
  false: 'Retrying the same request does not help.',
  varies: 'Retry the same request only when the answer carries `Retry-After`, after that delay.',
} as const;

describe('published error descriptions', () => {
  it('flags a summary that gives its own retry advice', () => {
    expect('The brain is reopening. Retry after `Retry-After`.').toMatch(RETRY_ADVICE);
    expect('Delete content to free space before retrying.').toMatch(RETRY_ADVICE);
    expect('Check the current state before you repeat it.').toMatch(RETRY_ADVICE);
    expect('`retryAt` says when the trial ends.').not.toMatch(RETRY_ADVICE);
  });

  it.each(Object.entries(CAUSES))(
    '%s gives one retry instruction, its own or the one its retryable value chooses',
    (code, cause) => {
      expect(cause.summary).not.toMatch(RETRY_ADVICE);
      expect(errorMeaning(code)).toBe(
        `${cause.summary} ${cause.retryInstruction ?? INSTRUCTION_BY_RETRYABLE[`${cause.retryable}`]}`,
      );
    },
  );

  it('tells a client retrying an unfinished rename to leave out the alias already saved', () => {
    expect(errorMeaning('RENAME_INCOMPLETE')).toMatch(
      /leaving out `alias` when `applied` names it/,
    );
    expect(errorMeaning('RENAME_INCOMPLETE')).not.toContain('Retry the same request');
  });
});
