import { setupI18n } from '@lingui/core';
import { describe, expect, test } from 'vitest';
import {
  basenamePreview,
  CreateBrainDialog,
  CreateBrainError,
  createBrainFailureText,
  joinPathPreview,
} from './CreateBrainDialog';

describe('joinPathPreview', () => {
  test('joins parent + name with forward slash by default', () => {
    expect(joinPathPreview('/Users/me/Projects', 'Foo')).toBe('/Users/me/Projects/Foo');
  });

  test('drops trailing slash on parent', () => {
    expect(joinPathPreview('/Users/me/Projects/', 'Foo')).toBe('/Users/me/Projects/Foo');
    expect(joinPathPreview('/Users/me/Projects//', 'Foo')).toBe('/Users/me/Projects/Foo');
  });

  test('uses backslash on Windows-style parents', () => {
    expect(joinPathPreview('C:\\Users\\me', 'Foo')).toBe('C:\\Users\\me\\Foo');
  });

  test('returns empty string when either side is empty', () => {
    expect(joinPathPreview('', 'Foo')).toBe('');
    expect(joinPathPreview('/Users/me', '')).toBe('');
    expect(joinPathPreview('', '')).toBe('');
  });
});

describe('basenamePreview', () => {
  test('extracts the trailing component from a POSIX path', () => {
    expect(basenamePreview('/Users/me/Projects/Foo')).toBe('Foo');
  });

  test('extracts the trailing component from a Windows path', () => {
    expect(basenamePreview('C:\\Users\\me\\Projects\\Foo')).toBe('Foo');
  });

  test('tolerates trailing separators', () => {
    expect(basenamePreview('/Users/me/Projects/Foo/')).toBe('Foo');
    expect(basenamePreview('C:\\Users\\me\\Foo\\')).toBe('Foo');
  });

  test('returns the input unchanged when there is no separator', () => {
    expect(basenamePreview('Foo')).toBe('Foo');
  });

  test('returns empty string for empty input', () => {
    expect(basenamePreview('')).toBe('');
  });
});

describe('the words a failed create shows', () => {
  const i18n = setupI18n();
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  const translate = (descriptor: Parameters<typeof i18n._>[0]) => i18n._(descriptor);

  test("a create main refused names the reason in the dialog's own words", () => {
    const refused = new CreateBrainError({
      kind: 'refused',
      reason: 'nested-project',
      message: 'Cannot create a brain inside an existing brain: /Users/me/notes',
    });

    expect(createBrainFailureText(refused, translate)).toBe(
      'A brain already exists at this location. Pick a different parent folder.',
    );
  });

  test('a create whose new brain the opener refused shows the message the refusal carries', () => {
    const message = 'OpenKnowledge cannot read the database recorded for /Users/me/notes.';
    const notOpened = new CreateBrainError({ kind: 'not-opened', message });

    expect(createBrainFailureText(notOpened, translate)).toBe(message);
  });

  test('a failure that carries no message shows the general line', () => {
    expect(
      createBrainFailureText(
        new CreateBrainError({ kind: 'not-opened', message: null }),
        translate,
      ),
    ).toBe('Could not create brain. Try again or pick a different location.');
    expect(createBrainFailureText(new Error('the request failed'), translate)).toBe(
      'Could not create brain. Try again or pick a different location.',
    );
  });
});

describe('CreateBrainDialog module', () => {
  test('exports component as a named function', () => {
    expect(typeof CreateBrainDialog).toBe('function');
  });

  test('exports named pure helpers', async () => {
    const mod = await import('./CreateBrainDialog');
    expect(typeof mod.CreateBrainDialog).toBe('function');
    expect(typeof mod.joinPathPreview).toBe('function');
    expect(typeof mod.basenamePreview).toBe('function');
    expect(typeof mod.createBrainFailureText).toBe('function');
  });
});
