import { FuseState, FuseV1Options } from '@electron/fuses';
import { describe, expect, test } from 'vitest';
import { expectedFuseState, targetFuses } from '../../scripts/target-fuses.mjs';

describe('packaged fuse targets', () => {
  test('give pages loaded from file: no extra privileges, since every window loads from the app’s own address', () => {
    expect(targetFuses[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe(false);
    expect(expectedFuseState(targetFuses[FuseV1Options.GrantFileProtocolExtraPrivileges])).toBe(
      FuseState.DISABLE,
    );
  });
});
