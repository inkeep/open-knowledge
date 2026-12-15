import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { EditorServerCapabilitiesRegistry } from './server-capabilities-registry.ts';

const WIN_A = 1;
const WIN_B = 2;

const STORE_BACKED = {
  storeOwnsDocIdentity: true,
  fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: false, assetDuplicate: false },
};

describe('EditorServerCapabilitiesRegistry', () => {
  test('a window that never pushed reads every file operation as offered', () => {
    const registry = new EditorServerCapabilitiesRegistry();
    registry.update(WIN_A, STORE_BACKED);

    expect(registry.current(WIN_B)).toEqual({
      storeOwnsDocIdentity: false,
      fileOps: ALL_FILE_OPS_CAPABILITIES,
    });
  });

  test('each window keeps the capabilities its own server reported', () => {
    const registry = new EditorServerCapabilitiesRegistry();
    registry.update(WIN_A, STORE_BACKED);
    registry.update(WIN_B, { storeOwnsDocIdentity: false, fileOps: ALL_FILE_OPS_CAPABILITIES });

    expect(registry.current(WIN_A)).toEqual(STORE_BACKED);
    expect(registry.current(WIN_B).fileOps.assetDuplicate).toBe(true);
  });

  test('a closed window stops lending its capabilities to an unfocused menu', () => {
    const registry = new EditorServerCapabilitiesRegistry();
    registry.update(WIN_A, STORE_BACKED);
    expect(registry.current(null)).toEqual(STORE_BACKED);

    registry.delete(WIN_A);

    expect(registry.current(null).fileOps).toEqual(ALL_FILE_OPS_CAPABILITIES);
  });
});
