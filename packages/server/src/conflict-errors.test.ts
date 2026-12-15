import { describe, expect, test } from 'vitest';
import { DocInConflictError } from './conflict-errors.ts';

describe('DocInConflictError', () => {
  test('carries the file payload and a discriminating name', () => {
    const err = new DocInConflictError({ file: 'a/b.md', intakeRefusal: 'invalid-utf8' });
    expect(err.file).toBe('a/b.md');
    expect(err.name).toBe('DocInConflictError');
    expect(err instanceof Error).toBe(true);
  });

  test('instanceof discrimination survives a rethrow chain', () => {
    const original = new DocInConflictError({ file: 'x.md', intakeRefusal: 'invalid-utf8' });
    function inner(): never {
      throw original;
    }
    function outer(): void {
      inner();
    }
    let caught: unknown;
    try {
      outer();
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof DocInConflictError).toBe(true);
  });
});
