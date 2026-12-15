import { describe, expect, test } from 'vitest';
import {
  desktopEnabledKey,
  inAppEnabledKey,
  resolveEnabled,
  terminalEnabledKey,
} from './enabled-agents';

describe('agent menu keys', () => {
  test('key builders are category-scoped and stable', () => {
    expect(inAppEnabledKey('registry', 'claude-acp')).toBe('in-app:registry:claude-acp');
    expect(terminalEnabledKey('codex')).toBe('terminal:codex');
    expect(desktopEnabledKey('claude-code')).toBe('desktop:claude-code');
  });

  test('resolveEnabled: override wins over the category default', () => {
    expect(resolveEnabled(undefined, true)).toBe(true);
    expect(resolveEnabled(undefined, false)).toBe(false);
    expect(resolveEnabled(true, false)).toBe(true);
    expect(resolveEnabled(false, true)).toBe(false);
  });
});
