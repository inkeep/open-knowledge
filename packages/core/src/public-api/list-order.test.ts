import { describe, expect, it } from 'vitest';
import { describeDefaultOrder, newestFirst, timeIdOrder } from './list-order.ts';

describe('the newest-first default order', () => {
  it('declares createdAt then id, both descending, and names other fields when given', () => {
    expect(describeDefaultOrder(newestFirst())).toBe(
      'Default order: `createdAt` descending, then `id` descending.',
    );
    expect(newestFirst('approvedAt', 'domain').keys.map(({ field }) => field)).toEqual([
      'approvedAt',
      'domain',
    ]);
  });

  it('sorts newer times first, the higher ID first on equal times, and unknown times last', () => {
    const { compare } = timeIdOrder(newestFirst());
    const rows = [
      { at: 100, id: 'b' },
      { at: null, id: 'a' },
      { at: 200, id: 'a' },
      { at: 100, id: 'c' },
      { at: null, id: 'z' },
      { at: 100, id: 'a' },
    ];

    expect(rows.toSorted(compare)).toEqual([
      { at: 200, id: 'a' },
      { at: 100, id: 'c' },
      { at: 100, id: 'b' },
      { at: 100, id: 'a' },
      { at: null, id: 'z' },
      { at: null, id: 'a' },
    ]);
  });

  it('compares IDs as numbers when the declaration says so, so 10 follows 9', () => {
    const { compare } = timeIdOrder({
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc', comparison: 'numeric' },
      ],
    });

    expect(
      [
        { at: 1, id: '9' },
        { at: 1, id: '100' },
        { at: 1, id: '10' },
      ].toSorted(compare),
    ).toEqual([
      { at: 1, id: '100' },
      { at: 1, id: '10' },
      { at: 1, id: '9' },
    ]);
  });

  it('follows the directions a declaration gives', () => {
    const { compare } = timeIdOrder({
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'asc' },
        { field: 'id', direction: 'asc' },
      ],
    });

    expect(
      [
        { at: 2, id: 'a' },
        { at: 1, id: 'b' },
        { at: 1, id: 'a' },
      ].toSorted(compare),
    ).toEqual([
      { at: 1, id: 'a' },
      { at: 1, id: 'b' },
      { at: 2, id: 'a' },
    ]);
  });

  it.for([
    ['no declaration', undefined],
    ['a natural order', { kind: 'natural', name: 'relevance', reason: 'by relevance' }],
    ['one field', { kind: 'fields', keys: [{ field: 'id', direction: 'asc' }] }],
    [
      'three fields',
      {
        kind: 'fields',
        keys: [
          { field: 'createdAt', direction: 'desc' },
          { field: 'name', direction: 'asc' },
          { field: 'id', direction: 'desc' },
        ],
      },
    ],
    [
      'an ID compared by code point',
      {
        kind: 'fields',
        keys: [
          { field: 'createdAt', direction: 'desc' },
          { field: 'id', direction: 'desc', comparison: 'code_point' },
        ],
      },
    ],
  ] as const)('refuses %s as a time-and-ID order', ([, order]) => {
    expect(() => timeIdOrder(order)).toThrow(/time field, then an ID field/);
  });
});
