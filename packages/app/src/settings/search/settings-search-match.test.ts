import type { MessageDescriptor } from '@lingui/core';
import { describe, expect, test } from 'vitest';
import { matchesSettingsSearch } from './settings-search-match';

const text = (message: string): MessageDescriptor => ({ id: message, message });
const english = (message: MessageDescriptor) => message.message ?? message.id;

const spelling = {
  label: text('Check spelling while typing'),
  description: text('Underlines misspelled words in the editor.'),
  keywords: [text('spellcheck')],
};

describe('settings search matching', () => {
  test('finds a setting by any word of its label, whatever the case', () => {
    expect(matchesSettingsSearch('SPELLING', spelling, english)).toBe(true);
    expect(matchesSettingsSearch('typing', spelling, english)).toBe(true);
  });

  test('finds a setting by its description or a keyword', () => {
    expect(matchesSettingsSearch('misspelled', spelling, english)).toBe(true);
    expect(matchesSettingsSearch('spellcheck', spelling, english)).toBe(true);
  });

  test('needs every word of the query somewhere in the setting', () => {
    expect(matchesSettingsSearch('check editor', spelling, english)).toBe(true);
    expect(matchesSettingsSearch('check theme', spelling, english)).toBe(false);
  });

  test('ignores surrounding spaces and finds nothing for a blank query', () => {
    expect(matchesSettingsSearch('  typing  ', spelling, english)).toBe(true);
    expect(matchesSettingsSearch('   ', spelling, english)).toBe(false);
    expect(matchesSettingsSearch('', spelling, english)).toBe(false);
  });

  test('matches the translated text, not the source text', () => {
    const french = (message: MessageDescriptor) =>
      message.message === 'Check spelling while typing'
        ? "Vérifier l'orthographe pendant la saisie"
        : '';
    expect(matchesSettingsSearch('orthographe', spelling, french)).toBe(true);
    expect(matchesSettingsSearch('spelling', spelling, french)).toBe(false);
  });

  test('a setting with no description or keywords matches on its label alone', () => {
    const wordWrap = { label: text('Word wrap') };
    expect(matchesSettingsSearch('wrap', wordWrap, english)).toBe(true);
    expect(matchesSettingsSearch('editor', wordWrap, english)).toBe(false);
  });
});
