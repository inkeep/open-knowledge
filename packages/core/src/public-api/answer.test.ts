import { describe, expect, test } from 'vitest';
import { commentAnswerFilledIn } from '../comments/v1-contract.ts';
import { nullFilledIn } from './answer.ts';

describe('nullFilledIn', () => {
  test('an earlier answer gets null for each field it left out', () => {
    const filled = nullFilledIn('uploadLimits', 'trashRetentionDays');
    expect(filled({ serves: { trash: false } })).toEqual({
      serves: { trash: false },
      uploadLimits: null,
      trashRetentionDays: null,
    });
  });

  test('a field the answer already sends keeps its value', () => {
    expect(nullFilledIn('resumeBelowBytes')({ resumeBelowBytes: 42 })).toEqual({
      resumeBelowBytes: 42,
    });
  });

  test('fields inside list items and keyed entries are filled', () => {
    expect(
      nullFilledIn('items[].snippet')({ items: [{ id: 'a' }, { id: 'b', snippet: 'x' }] }),
    ).toEqual({
      items: [
        { id: 'a', snippet: null },
        { id: 'b', snippet: 'x' },
      ],
    });
    expect(
      nullFilledIn('settings.*.changeBlocked')({
        settings: { a: { value: 1 }, b: { value: 2, changeBlocked: { file: 'f' } } },
      }),
    ).toEqual({
      settings: {
        a: { value: 1, changeBlocked: null },
        b: { value: 2, changeBlocked: { file: 'f' } },
      },
    });
  });

  test('a nested field is filled only where its parent is present', () => {
    const filled = nullFilledIn('summary', 'summary.hint');
    expect(filled({ version: 'v1' })).toEqual({ version: 'v1', summary: null });
    expect(filled({ summary: { value: 'Fix typo' } })).toEqual({
      summary: { value: 'Fix typo', hint: null },
    });
    expect(nullFilledIn('summary.hint')({ version: 'v1' })).toEqual({ version: 'v1' });
  });

  test('an answer that is not an object passes through unchanged', () => {
    expect(nullFilledIn('snippet')(undefined)).toBeUndefined();
    expect(nullFilledIn('snippet')('text')).toBe('text');
  });
});

describe('commentAnswerFilledIn', () => {
  const lost = { id: 't1', passage: { kind: 'lost' } };
  const current = { id: 't2', passage: { kind: 'current', text: 'Hello' } };

  test('a lost passage from an earlier answer gets a null reason, a current one is unchanged', () => {
    expect(commentAnswerFilledIn({ items: [lost, current] })).toEqual({
      items: [{ id: 't1', passage: { kind: 'lost', reason: null } }, current],
    });
  });

  test('a single thread and a thread inside a message answer are filled', () => {
    expect(commentAnswerFilledIn(lost)).toEqual({
      id: 't1',
      passage: { kind: 'lost', reason: null },
    });
    expect(commentAnswerFilledIn({ message: { id: 'm1' }, thread: lost })).toEqual({
      message: { id: 'm1' },
      thread: { id: 't1', passage: { kind: 'lost', reason: null } },
    });
  });

  test('an ambiguous reason is kept', () => {
    const ambiguous = { id: 't3', passage: { kind: 'lost', reason: 'ambiguous' } };
    expect(commentAnswerFilledIn(ambiguous)).toEqual(ambiguous);
  });
});
