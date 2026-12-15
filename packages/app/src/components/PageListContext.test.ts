import { describe, expect, test } from 'vitest';
import { assetVersionsOf, mergePageSets, pruneConfirmedOptimisticPages } from './PageListContext';

const SHA = 'a'.repeat(64);
const partsEtag = (digit: string) => `"sha256-parts-8388608-${digit.repeat(64)}"`;
const MODIFIED = '2026-10-13T00:00:00.000Z';

describe('PageListContext helpers', () => {
  test('mergePageSets keeps optimistic created pages visible until server confirms them', () => {
    const merged = mergePageSets(new Set(['STORIES']), new Set(['Y']));
    expect([...merged].sort()).toEqual(['STORIES', 'Y']);
  });

  test('pruneConfirmedOptimisticPages removes pages once the server index includes them', () => {
    const pending = pruneConfirmedOptimisticPages(new Set(['Y', 'tim']), new Set(['Y', 'STORIES']));
    expect([...pending]).toEqual(['tim']);
  });

  test.each(['cloud', 'local'] as const)(
    'on a %s host, a same-size replace of a multipart asset changes its listing version and a rename keeps it',
    (host) => {
      const before = new Map(
        assetVersionsOf(
          [{ kind: 'asset', path: 'clip.mp4', etag: partsEtag('b'), size: 30, modified: MODIFIED }],
          host,
        ),
      );
      const replaced = new Map(
        assetVersionsOf(
          [{ kind: 'asset', path: 'clip.mp4', etag: partsEtag('c'), size: 30, modified: MODIFIED }],
          host,
        ),
      );
      const renamed = new Map(
        assetVersionsOf(
          [
            {
              kind: 'asset',
              path: 'renamed.mp4',
              etag: partsEtag('b'),
              size: 30,
              modified: '2026-10-13T00:05:00.000Z',
            },
          ],
          host,
        ),
      );
      expect(before.get('clip.mp4')).toBeDefined();
      expect(replaced.get('clip.mp4')).not.toBe(before.get('clip.mp4'));
      expect(renamed.get('renamed.mp4')).toBe(before.get('clip.mp4'));
    },
  );

  const ROWS = [
    { kind: 'asset', path: 'single.png', sha256: SHA, etag: `"sha256-${SHA}"`, size: 3 },
    {
      kind: 'asset',
      path: 'parts.mp4',
      etag: partsEtag('b'),
      changeKey: 'k1',
      size: 30,
      modified: MODIFIED,
    },
    { kind: 'file', path: 'local.json', changeKey: 'k2', size: 4, modified: MODIFIED },
    { kind: 'file', path: 'older.json', size: 4, modified: MODIFIED },
    { kind: 'asset', path: 'coming.mp4', state: 'uploading', size: 30, modified: MODIFIED },
  ];

  test('on a cloud host the listing version is the record ETag the server compares, then the change key, then size and time', () => {
    expect(Object.fromEntries(assetVersionsOf(ROWS, 'cloud'))).toEqual({
      'single.png': `"sha256-${SHA}"`,
      'parts.mp4': partsEtag('b'),
      'local.json': 'k2',
      'older.json': `4-${MODIFIED}`,
    });
  });

  test('on a local host the listing version keeps the whole-file digest first, then the etag, then the change key, then size and time', () => {
    expect(Object.fromEntries(assetVersionsOf(ROWS, 'local'))).toEqual({
      'single.png': SHA,
      'parts.mp4': partsEtag('b'),
      'local.json': 'k2',
      'older.json': `4-${MODIFIED}`,
    });
  });
});
