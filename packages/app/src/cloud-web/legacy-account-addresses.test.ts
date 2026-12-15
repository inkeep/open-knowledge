import { describe, expect, test } from 'vitest';
import {
  isLegacyWorkspacePluginsSplat,
  isRetiredWorkspaceBrainsSplat,
} from './legacy-account-addresses';

describe('the retired Plugins addresses', () => {
  test('the workspace settings Plugins section is recognized, other sections are not', () => {
    expect(isLegacyWorkspacePluginsSplat('plugins')).toBe(true);
    expect(isLegacyWorkspacePluginsSplat('plugins/')).toBe(true);
    expect(isLegacyWorkspacePluginsSplat('members')).toBe(false);
    expect(isLegacyWorkspacePluginsSplat(undefined)).toBe(false);
  });
});

describe('the retired workspace settings Brains addresses', () => {
  test.each(['projects', 'projects/', 'brains', 'brains/'])('%s is recognized', (splat) => {
    expect(isRetiredWorkspaceBrainsSplat(splat)).toBe(true);
  });

  test.each(['storage', 'members', 'brainsx', undefined])('%s is not', (splat) => {
    expect(isRetiredWorkspaceBrainsSplat(splat)).toBe(false);
  });
});
