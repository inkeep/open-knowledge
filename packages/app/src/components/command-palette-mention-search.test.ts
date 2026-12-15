import { describe, expect, test } from 'vitest';
import {
  createMentionSearchRetry,
  MentionSearchStoppedError,
  MentionSearchWaitError,
  mentionSearchRetryDelay,
} from './command-palette-mention-search';
import {
  COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS,
  COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS,
  COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS,
  COMMAND_PALETTE_SEARCH_WARMING_POLL_MS,
} from './command-palette-search';

function retryAnswers(
  retry: (failureCount: number, error: unknown) => boolean,
  error: unknown,
  failures: number,
): boolean[] {
  return Array.from({ length: failures }, (_, failureCount) => retry(failureCount, error));
}

describe('mention search retry', () => {
  test('a search that is not ready is polled a bounded number of times', () => {
    const retry = createMentionSearchRetry(() => 0);
    const waiting = new MentionSearchWaitError('not-ready');
    const answers = retryAnswers(retry, waiting, COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS + 1);
    expect(answers.filter(Boolean)).toHaveLength(COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS);
    expect(answers.at(-1)).toBe(false);
  });

  test('waits the server names are honored until the time budget runs out', () => {
    let clock = 0;
    const retry = createMentionSearchRetry(() => clock);
    const serverWaitMs = 50_000;
    const waiting = new MentionSearchWaitError('not-ready', serverWaitMs);
    expect(mentionSearchRetryDelay(0, waiting)).toBe(serverWaitMs);

    expect(retry(0, waiting)).toBe(true);
    clock += serverWaitMs;
    expect(retry(1, waiting)).toBe(true);
    clock += serverWaitMs;
    expect(clock + serverWaitMs).toBeGreaterThan(COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS);
    expect(retry(2, waiting)).toBe(false);
  });

  test('a wait shorter than the poll interval uses the poll interval', () => {
    const waiting = new MentionSearchWaitError('transient', 10);
    expect(mentionSearchRetryDelay(0, waiting)).toBe(COMMAND_PALETTE_SEARCH_WARMING_POLL_MS);
  });

  test('a stopped search and any other failure are not retried', () => {
    const retry = createMentionSearchRetry(() => 0);
    expect(retry(0, new MentionSearchStoppedError('paused'))).toBe(false);
    expect(retry(0, new Error('boom'))).toBe(false);
  });

  test('each fetch starts with a full poll cap and a full time budget', () => {
    let clock = 0;
    const retry = createMentionSearchRetry(() => clock);
    const waiting = new MentionSearchWaitError('not-ready');
    retryAnswers(retry, waiting, COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS + 1);
    expect(retry(COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS + 1, waiting)).toBe(false);

    clock += COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS * 2;
    const answers = retryAnswers(retry, waiting, COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS + 1);
    expect(answers.filter(Boolean)).toHaveLength(COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS);
  });

  test('a missing brain id is polled under its own shorter cap', () => {
    const retry = createMentionSearchRetry(() => 0);
    const waiting = new MentionSearchWaitError('no-project-id');
    const answers = retryAnswers(retry, waiting, COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS + 1);
    expect(answers.filter(Boolean)).toHaveLength(COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS);
    expect(answers.at(-1)).toBe(false);
  });
});
