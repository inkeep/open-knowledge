import { describe, expect, test } from 'vitest';
import { missingVariantCopy } from './cloud-folder-review';

describe('missingVariantCopy', () => {
  test('names a missing operation variant by its published spelling', () => {
    expect(missingVariantCopy('document_delete')).toBe('Deleting documents');
    expect(missingVariantCopy('asset_rename')).toBe('Renaming attachments');
  });

  test('shows a variant this version does not name as it arrived', () => {
    expect(missingVariantCopy('a-later-variant')).toBe('a-later-variant');
  });
});
