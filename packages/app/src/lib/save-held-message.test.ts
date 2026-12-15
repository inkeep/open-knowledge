import { beforeAll, describe, expect, test } from 'vitest';
import { i18n } from './i18n';
import { saveHeldMessage } from './save-held-message';

beforeAll(() => {
  i18n.activate('en');
});

describe('saveHeldMessage', () => {
  test('a cause this app does not know still says the file was not saved and edits are kept', () => {
    expect(i18n._({ ...saveHeldMessage('disk-quota'), values: { file: 'notes.md' } })).toBe(
      'notes.md was not saved. Your edits stay here.',
    );
  });

  test('a known cause keeps its specific reason', () => {
    expect(i18n._({ ...saveHeldMessage('keeps_changing'), values: { file: 'notes.md' } })).toBe(
      'notes.md was not saved because it kept changing outside OpenKnowledge. Your edits stay here, and saving is tried again.',
    );
  });
});
