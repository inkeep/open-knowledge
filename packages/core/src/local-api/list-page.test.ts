import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { PAGE_CURSOR_MAX_LENGTH } from '../public-api/schemas.ts';
import {
  encodeLocalListCursor,
  type LocalListOrder,
  localListPage,
  readLocalListCursor,
} from './list-page.ts';

interface Row {
  readonly name: string;
  readonly rank: number;
}

type Position = readonly [number, string];

const PositionSchema = z.tuple([z.number().int(), z.string().min(1)]);

const byRankThenName: LocalListOrder<Row, Position> = {
  position: (row) => [row.rank, row.name],
  compare: (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0),
};

const rows: Row[] = [
  { name: 'c', rank: 2 },
  { name: 'a', rank: 1 },
  { name: 'b', rank: 2 },
  { name: 'd', rank: 3 },
];

function page(
  list: readonly Row[],
  request: { readonly cursor?: string; readonly limit: number },
): { readonly names: string[]; readonly nextCursor: string | null } {
  const read = readLocalListCursor(request.cursor, PositionSchema);
  if (read.kind === 'malformed') throw new Error('the cursor was refused');
  const answer = localListPage(list, { after: read.after, limit: request.limit }, byRankThenName);
  return { names: answer.items.map((row) => row.name), nextCursor: answer.nextCursor };
}

describe('localListPage', () => {
  test('pages every row once in the list order, and ends with a null cursor', () => {
    const first = page(rows, { limit: 3 });
    expect(first.names).toEqual(['a', 'b', 'c']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = page(rows, { cursor: first.nextCursor ?? '', limit: 3 });
    expect(second).toEqual({ names: ['d'], nextCursor: null });
  });

  test('answers one page with a null cursor when every row fits', () => {
    expect(page(rows, { limit: 4 })).toEqual({ names: ['a', 'b', 'c', 'd'], nextCursor: null });
    expect(page([], { limit: 4 })).toEqual({ names: [], nextCursor: null });
  });

  test('resumes after the last row a page answered, even when that row is gone, and picks up a row added later in the order', () => {
    const first = page(rows, { limit: 2 });
    expect(first.names).toEqual(['a', 'b']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const changed = [
      ...rows.filter((row) => row.name !== 'b'),
      { name: 'aa', rank: 1 },
      { name: 'e', rank: 3 },
    ];
    expect(page(changed, { cursor: first.nextCursor ?? '', limit: 10 })).toEqual({
      names: ['c', 'd', 'e'],
      nextCursor: null,
    });
  });
});

describe('readLocalListCursor', () => {
  test('reads no cursor as the start of the list', () => {
    expect(readLocalListCursor(undefined, PositionSchema)).toEqual({
      kind: 'read',
      after: undefined,
    });
  });

  test('refuses a malformed cursor, a cursor of another position shape, and a cursor not in its one encoding', () => {
    const first = page(rows, { limit: 1 });
    expect(first.nextCursor).toEqual(expect.any(String));
    const issued = first.nextCursor ?? '';
    for (const cursor of [
      'not a cursor',
      'bm90IGpzb24',
      encodeLocalListCursor('x'),
      encodeLocalListCursor(['1', 'a']),
      btoa(JSON.stringify([1, 'a'])),
      `${issued}=`,
      `${issued}A`,
    ])
      expect(readLocalListCursor(cursor, PositionSchema)).toEqual({ kind: 'malformed' });
  });

  test('issues cursors a request accepts back', () => {
    const long = { name: 'n'.repeat(60), rank: Number.MAX_SAFE_INTEGER };
    const cursor = page([long, { name: 'z', rank: Number.MAX_SAFE_INTEGER }], {
      limit: 1,
    }).nextCursor;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor?.length).toBeLessThanOrEqual(PAGE_CURSOR_MAX_LENGTH);
  });
});
