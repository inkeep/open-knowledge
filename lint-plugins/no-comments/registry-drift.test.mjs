import { describe, expect, test } from 'vitest';
import {
  documentedViolationClasses,
  emittedViolationClasses,
} from './documented-classes.test-helper.mjs';

describe('every violation class a diagnostic links to has a README section', () => {
  test('it heads a section for every violation class the source names, and no other', () => {
    const emitted = emittedViolationClasses();
    expect(emitted.length).toBeGreaterThan(0);
    expect([...documentedViolationClasses()].sort()).toStrictEqual([...emitted].sort());
  });
});
