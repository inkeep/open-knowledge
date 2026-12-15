import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { reversibleList, sortableList, unsupportedSortOf } from './list-sort.ts';

const things = sortableList({
  fields: {
    createdAt: { means: 'when it was made.', backedBy: ['createdAt'] },
    size: { means: 'how big it is.', backedBy: ['size.used'] },
  },
  defaultField: 'createdAt',
  defaultOrder: 'desc',
  tieBreak: 'id',
  ties: 'Ties break by `id`.',
});

const input = z.strictObject({ limit: z.number().int().min(1), ...things.shape });

function issuesOf(value: unknown) {
  const parsed = input.safeParse(value);
  if (parsed.success) throw new Error('Expected the input to be refused');
  return parsed.error.issues;
}

describe('sortableList', () => {
  it('declares the default order from the same field and direction the parameters default to', () => {
    expect(things.defaultOrder).toEqual({
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
    });
    expect(input.parse({ limit: 1 })).toEqual({ limit: 1, sortBy: 'createdAt', sortOrder: 'desc' });
  });
});

describe('reversibleList', () => {
  it('refuses a default order whose keys run in different directions, which sortOrder could not reverse', () => {
    expect(() =>
      reversibleList({
        kind: 'fields',
        keys: [
          { field: 'deletedAt', direction: 'desc' },
          { field: 'id', direction: 'asc' },
        ],
      }),
    ).toThrow(/one direction/);
    expect(
      reversibleList({
        kind: 'fields',
        keys: [
          { field: 'createdAt', direction: 'asc' },
          { field: 'id', direction: 'asc' },
        ],
      }).shape.sortOrder.parse(undefined),
    ).toBe('asc');
  });
});

describe('unsupportedSortOf', () => {
  it('names the refused sort parameter with the values it takes', () => {
    expect(unsupportedSortOf(issuesOf({ limit: 1, sortBy: 'name' }), [input])).toEqual({
      field: 'sortBy',
      allowed: ['createdAt', 'size'],
    });
    expect(unsupportedSortOf(issuesOf({ limit: 1, sortOrder: 'up' }), [input])).toEqual({
      field: 'sortOrder',
      allowed: ['asc', 'desc'],
    });
  });

  it('leaves a failure that also names another field, or a sort no list declared, to generic validation', () => {
    expect(unsupportedSortOf(issuesOf({ limit: 0, sortBy: 'name' }), [input])).toBeUndefined();
    expect(unsupportedSortOf(issuesOf({ limit: 0 }), [input])).toBeUndefined();
    const undeclared = z.strictObject({ sortBy: z.enum(['name']) });
    const refused = undeclared.safeParse({ sortBy: 'size' });
    if (refused.success) throw new Error('Expected the undeclared sort to be refused');
    expect(unsupportedSortOf(refused.error.issues, [undeclared])).toBeUndefined();
  });
});
