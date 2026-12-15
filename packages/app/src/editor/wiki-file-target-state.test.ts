import { describe, expect, test } from 'vitest';
import { wikiEmbedFileTargetState } from './wiki-file-target-state';

const STORED = { src: 'spec.pdf', target: 'spec.pdf' };
const LOADED = {
  loading: false,
  listed: true,
  error: null,
  savedListing: false,
  assetPaths: new Set(['assets/spec.pdf']),
  filePaths: new Set<string>(),
};

describe('wikiEmbedFileTargetState', () => {
  test('a wiki attachment waits while the file list loads', () => {
    expect(
      wikiEmbedFileTargetState('WikiEmbedFile', STORED, 'spec.pdf', { ...LOADED, loading: true }),
    ).toBe('awaiting-listing');
  });

  test('a loaded file list without the file marks it missing, and one with it does not', () => {
    expect(wikiEmbedFileTargetState('WikiEmbedFile', STORED, 'spec.pdf', LOADED)).toBe('missing');
    expect(
      wikiEmbedFileTargetState('WikiEmbedFile', STORED, '/assets/spec.pdf', LOADED),
    ).toBeUndefined();
  });

  test.each([
    ['a saved offline copy of the list', { savedListing: true }],
    ['a list whose last load failed', { error: 'Failed to load pages' }],
    ['the empty list of a page with no file list', { listed: false }],
  ])('%s never marks a file missing', (_case, change) => {
    expect(
      wikiEmbedFileTargetState('WikiEmbedFile', STORED, 'spec.pdf', { ...LOADED, ...change }),
    ).toBeUndefined();
  });

  test('a hand-written File block gets no state from the list', () => {
    expect(wikiEmbedFileTargetState('File', STORED, 'spec.pdf', LOADED)).toBeUndefined();
  });
});
