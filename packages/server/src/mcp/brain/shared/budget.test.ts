import { describe, expect, test } from 'vitest';
import { clampText, fitToByteBudget, RESPONSE_BYTE_BUDGET } from './budget.ts';

describe('fitToByteBudget', () => {
  test('keeps everything when the items fit', () => {
    expect(fitToByteBudget([{ a: 1 }, { a: 2 }], 1024)).toEqual({
      kept: [{ a: 1 }, { a: 2 }],
      omitted: 0,
    });
  });

  test('keeps an item that lands exactly on the budget and sheds one byte past it', () => {
    const items = [{ a: 1 }, { a: 2 }];
    expect(fitToByteBudget(items, 15)).toEqual({ kept: items, omitted: 0 });
    expect(fitToByteBudget(items, 14)).toEqual({ kept: [{ a: 1 }], omitted: 1 });
    expect(fitToByteBudget(items, 16)).toEqual({ kept: items, omitted: 0 });
  });

  test('sheds the tail and counts it once the budget is spent', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ pad: 'x'.repeat(100), i }));
    const result = fitToByteBudget(items, 300);
    expect(result.kept).toEqual(items.slice(0, 2));
    expect(result.omitted).toBe(8);
  });

  test('sheds every item when the first already overruns', () => {
    expect(fitToByteBudget([{ pad: 'x'.repeat(500) }], 10)).toEqual({ kept: [], omitted: 1 });
  });

  test('counts bytes, not characters, so multibyte text sheds sooner', () => {
    const ascii = fitToByteBudget(
      Array.from({ length: 40 }, () => ({ s: 'a'.repeat(20) })),
      400,
    );
    const astral = fitToByteBudget(
      Array.from({ length: 40 }, () => ({ s: '𝔘'.repeat(20) })),
      400,
    );
    expect(astral.kept.length).toBeLessThan(ascii.kept.length);
  });

  test('defaults to the shared response budget', () => {
    expect(RESPONSE_BYTE_BUDGET).toBe(256 * 1024);
    expect(fitToByteBudget([{ a: 1 }]).omitted).toBe(0);
  });
});

describe('clampText', () => {
  test('leaves text inside the cap untouched', () => {
    expect(clampText('hello', 64)).toBe('hello');
  });

  test('clamps ASCII to exactly the cap at cap-1, cap and cap+1', () => {
    expect(clampText('x'.repeat(99), 100)).toBe('x'.repeat(99));
    expect(clampText('x'.repeat(100), 100)).toBe('x'.repeat(100));
    expect(clampText('x'.repeat(101), 100)).toBe('x'.repeat(100));
  });

  test('never emits a broken multibyte character', () => {
    expect(clampText('é'.repeat(50), 5)).toBe('éé');
    expect(clampText('é'.repeat(50), 6)).toBe('ééé');
    expect(clampText('é'.repeat(50), 7)).toBe('ééé');
  });

  test('never emits a broken astral pair', () => {
    expect(clampText('𝔘'.repeat(10), 3)).toBe('');
    expect(clampText('𝔘'.repeat(10), 4)).toBe('𝔘');
    expect(clampText('𝔘'.repeat(10), 5)).toBe('𝔘');
  });

  test('keeps a replacement character the text really ends in', () => {
    expect(clampText(`a�${'b'.repeat(10)}`, 4)).toBe('a�');
  });
});
