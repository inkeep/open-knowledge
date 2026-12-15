import { describe, expect, test } from 'vitest';
import { shouldHealStrandedDoc } from './sync-coordinator.ts';

describe('stranded-doc heal decision', () => {
  test('heals a doc that lost its connection but still has its file', () => {
    expect(
      shouldHealStrandedDoc({ alreadyBound: false, serverKnowsDoc: true, localFileExists: true }),
    ).toBe(true);
  });

  test('refuses a doc whose local file is gone, so a failed delete is never resurrected', () => {
    expect(
      shouldHealStrandedDoc({ alreadyBound: false, serverKnowsDoc: true, localFileExists: false }),
    ).toBe(false);
  });

  test('leaves an already-bound doc alone', () => {
    expect(
      shouldHealStrandedDoc({ alreadyBound: true, serverKnowsDoc: true, localFileExists: true }),
    ).toBe(false);
  });

  test('leaves a doc the server no longer lists to the delete path', () => {
    expect(
      shouldHealStrandedDoc({ alreadyBound: false, serverKnowsDoc: false, localFileExists: true }),
    ).toBe(false);
  });

  test('a doc that is gone on both sides is never healed', () => {
    expect(
      shouldHealStrandedDoc({ alreadyBound: false, serverKnowsDoc: false, localFileExists: false }),
    ).toBe(false);
  });
});
