import { describe, expect, test } from 'vitest';
import { BASE16_SLOTS } from '../../theme/base16.ts';
import {
  SavedThemeSchemeAnswerReader,
  SavedThemeSchemeAnswerSchema,
  SavedThemeSchemeRecordSchema,
  SavedThemeSchemeSchema,
  SavedThemeSchemeWriteSchema,
  savedThemeSchemeToSave,
} from './saved-themes.ts';

function scheme(name: string, author?: string) {
  return {
    name,
    ...(author === undefined ? {} : { author }),
    variant: 'dark' as const,
    palette: Object.fromEntries(BASE16_SLOTS.map((slot) => [slot, '#123456'])),
  };
}

describe('SavedThemeSchemeSchema metadata', () => {
  test.each([
    ['name', scheme('\u0085', 'Ada')],
    ['author', scheme('Valid', '\u0085')],
  ])('rejects a U+0085 NEXT LINE-only %s', (_field, input) => {
    expect(SavedThemeSchemeSchema.safeParse(input).success).toBe(false);
  });

  test('preserves accepted boundary whitespace without transforming it', () => {
    const input = scheme('  Theme\t', '\n Ada \r');
    const parsed = SavedThemeSchemeSchema.safeParse(input);

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.name).toBe(input.name);
    expect(parsed.data.author).toBe(input.author);
  });
});

describe('a saved theme with no author', () => {
  test('answers its author as null', () => {
    const answered = SavedThemeSchemeRecordSchema.parse(scheme('Ocean'));
    expect(answered.author).toBeNull();
    expect(SavedThemeSchemeAnswerSchema.safeParse(answered).success).toBe(true);
  });

  test('is read as having no author from a server that leaves author out', () => {
    expect(SavedThemeSchemeAnswerReader.parse(scheme('Ocean')).author).toBeNull();
  });

  test('is still accepted without an author in a theme to save', () => {
    expect(SavedThemeSchemeSchema.safeParse(scheme('Ocean')).success).toBe(true);
  });

  test('can be sent back to a theme write exactly as it was answered', () => {
    const answered = SavedThemeSchemeRecordSchema.parse(scheme('Ocean'));
    expect(SavedThemeSchemeWriteSchema.parse(answered)).toEqual(scheme('Ocean'));
    expect(SavedThemeSchemeWriteSchema.parse(scheme('Ocean', 'Ada'))).toEqual(
      scheme('Ocean', 'Ada'),
    );
  });

  test('can be saved back as it was answered once its null author is dropped', () => {
    const answered = SavedThemeSchemeRecordSchema.parse(scheme('Ocean'));
    expect(SavedThemeSchemeSchema.safeParse(savedThemeSchemeToSave(answered)).success).toBe(true);
  });
});
