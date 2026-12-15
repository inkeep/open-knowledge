import { describe, expect, test } from 'vitest';
import { extensionOf } from './extension.ts';

describe('extensionOf', () => {
  test('trailing whitespace in a name does not change its kind', () => {
    expect(extensionOf('drop-shot.png ')).toBe('png');
    expect(extensionOf('folder/Shot.PNG  ')).toBe('png');
    expect(extensionOf('notes.md\t')).toBe('md');
  });

  test('a name with no extension, a dotfile and a trailing dot have none', () => {
    expect(extensionOf('Makefile ')).toBe('');
    expect(extensionOf('.gitignore')).toBe('');
    expect(extensionOf('shot.png. ')).toBe('');
  });
});
