import { describe, expect, it } from 'vitest';
import { EXPECTATIONS } from './expectations/index.ts';
import {
  CLOUD_CAPABILITY_PROFILE,
  capabilityExpectation,
  type Expectation,
  FOLDER_HOST_CAPABILITY_PROFILE,
} from './types.ts';

function engagesSomeDeclaredProfile(expectation: Expectation): boolean {
  if (expectation.kind === 'universal') return true;
  return (
    expectation.engages(FOLDER_HOST_CAPABILITY_PROFILE) ||
    expectation.engages(CLOUD_CAPABILITY_PROFILE)
  );
}

describe('conformance matrix — no expectation engages nowhere', () => {
  for (const expectation of EXPECTATIONS) {
    it(`${expectation.id} engages at least one declared profile`, () => {
      expect(engagesSomeDeclaredProfile(expectation)).toBe(true);
    });
  }

  it('the gate flags a rule that engages on neither profile (guard the guard)', () => {
    const engagesNowhere = capabilityExpectation({
      id: 'planted-engages-nowhere',
      engages: () => false,
      whenEngaged: async () => {},
      whenStoodDown: async () => {},
    });
    expect(engagesSomeDeclaredProfile(engagesNowhere)).toBe(false);
  });
});
