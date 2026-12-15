import { describe, expect, test } from 'vitest';
import { SettingsThemeIdSchema } from './settings-themes.ts';
import { deriveSavedThemeId, parseSavedThemeId } from './theme-plugins.ts';

describe('the public API theme ID', () => {
  test('accepts exactly the IDs the saved-theme store derives from a file name', () => {
    const stems = [
      'ocean',
      'nord--dark',
      '-leading',
      'trailing-',
      '---',
      'a',
      'a'.repeat(26),
      'a'.repeat(27),
      'Upper',
      'café',
      'sub/dir',
      'with space',
      '',
    ];
    for (const stem of stems) {
      const derived = deriveSavedThemeId(stem);
      const id = `saved-${stem}`;
      expect({ stem, contract: SettingsThemeIdSchema.safeParse(id).success }).toEqual({
        stem,
        contract: derived.ok,
      });
      expect({ stem, parsed: parseSavedThemeId(id).ok }).toEqual({ stem, parsed: derived.ok });
    }
  });
});
