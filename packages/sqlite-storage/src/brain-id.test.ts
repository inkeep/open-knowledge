import { describe, expect, test } from 'vitest';
import { InvalidBrainIdError, isCanonicalBrainId, parseBrainId } from './brain-id.ts';

const UUID = '6c1f7a0e-1111-4222-8333-444455556666';
const BRAIN = 'brn_01h455vb4pex5vsknk084sn02q';

describe('parseBrainId', () => {
  test('a brn_ id addresses the brain under its own spelling', () => {
    expect(parseBrainId(BRAIN)).toBe(BRAIN);
  });

  test.each(['', '.', '..', 'brn_a/brn_b', 'brn_a\\brn_b', 'note\0', '\ud800'])(
    'refuses %j, which would not name one storage prefix',
    (raw) => {
      expect(() => parseBrainId(raw)).toThrow(InvalidBrainIdError);
    },
  );
});

describe('isCanonicalBrainId', () => {
  test.each([UUID, '00000000-0000-0000-0000-000000000000', BRAIN])('accepts %j', (value) => {
    expect(isCanonicalBrainId(value)).toBe(true);
  });

  test.each(['', '..', 'brn_a/brn_b', undefined, 42])(
    'refuses %j, which parseBrainId would not return',
    (value) => {
      expect(isCanonicalBrainId(value)).toBe(false);
    },
  );
});
