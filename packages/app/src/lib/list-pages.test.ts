import { describe, expect, test } from 'vitest';
import { readListPages } from '@/lib/list-pages';

function pages(...answers: { items: number[]; nextCursor: string | null }[]) {
  const asked: (string | undefined)[] = [];
  return {
    asked,
    list: async (cursor: string | undefined) => {
      asked.push(cursor);
      const answer = answers[asked.length - 1];
      if (answer === undefined) throw new Error('read past the last page');
      return answer;
    },
  };
}

describe('readListPages', () => {
  test('reads pages until nextCursor is null, passing each cursor back', async () => {
    const reads = pages(
      { items: [1, 2], nextCursor: 'a' },
      { items: [3], nextCursor: 'b' },
      { items: [4], nextCursor: null },
    );
    const answer = await readListPages(reads.list);
    expect(answer.items).toEqual([1, 2, 3, 4]);
    expect(answer.truncated).toBe(false);
    expect(reads.asked).toEqual([undefined, 'a', 'b']);
  });

  test('stops at the cap and says more remain', async () => {
    const reads = pages({ items: [1, 2], nextCursor: 'a' }, { items: [3, 4], nextCursor: 'b' });
    const answer = await readListPages(reads.list, 3);
    expect(answer.items).toEqual([1, 2, 3]);
    expect(answer.truncated).toBe(true);
    expect(reads.asked).toEqual([undefined, 'a']);
  });

  test('refuses a cursor the server repeats instead of reading forever', async () => {
    const reads = pages({ items: [1], nextCursor: 'a' }, { items: [2], nextCursor: 'a' });
    await expect(readListPages(reads.list)).rejects.toThrow('The API repeated a page cursor.');
  });
});
