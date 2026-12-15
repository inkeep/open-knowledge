import { describe, expect, test } from 'vitest';
import { missingTargetDialogSeed, normalizeDocPathInput } from './doc-paths';

describe('normalizeDocPathInput', () => {
  test('trims and removes relative prefixes, keeping the extension', () => {
    expect(normalizeDocPathInput('  ./guides/install.mdx  ')).toBe('guides/install.mdx');
    expect(normalizeDocPathInput('/notes/today.md')).toBe('notes/today.md');
  });
});

describe('missingTargetDialogSeed', () => {
  test('returns the parent directory and keeps the extension a link names', () => {
    expect(missingTargetDialogSeed('./guides/install.mdx')).toEqual({
      initialDir: 'guides',
      suggestedName: 'install.mdx',
    });
  });

  test('returns root defaults for empty input', () => {
    expect(missingTargetDialogSeed('')).toEqual({
      initialDir: '',
      suggestedName: 'untitled.md',
    });
  });

  test('gives a link that names no extension the default page extension', () => {
    expect(missingTargetDialogSeed('readme')).toEqual({
      initialDir: '',
      suggestedName: 'readme.md',
    });
  });
});
