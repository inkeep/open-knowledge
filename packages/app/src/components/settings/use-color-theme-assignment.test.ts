import { describe, expect, test } from 'vitest';
import {
  type ColorThemeAssignmentInput,
  planColorThemeAssignment,
} from './use-color-theme-assignment';

function plan(overrides: Partial<ColorThemeAssignmentInput>) {
  return planColorThemeAssignment({
    appearance: undefined,
    selection: { light: 'default', dark: 'default' },
    slot: 'light',
    id: 'catppuccin-latte',
    ...overrides,
  });
}

describe('planColorThemeAssignment', () => {
  test('assigning one slot names only that setting and leaves the other stored id alone', () => {
    const result = plan({
      appearance: { colorThemeDark: 'saved-gone' },
      selection: { light: 'default', dark: 'default' },
      slot: 'light',
      id: 'catppuccin-latte',
    });
    expect(result.next).toEqual({ light: 'catppuccin-latte', dark: 'default' });
    expect(result.change).toEqual({ set: { 'appearance.colorThemeLight': 'catppuccin-latte' } });
  });
});
