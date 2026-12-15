import { describe, expect, test } from 'vitest';
import {
  filterOmnibarRecents,
  makeOmnibarRecentKey,
  type OmnibarRecentEntry,
  rememberOmnibarRecent,
} from './command-palette-recents';

describe('rememberOmnibarRecent', () => {
  test('dedupes by kind and path and moves the latest entry to the front', () => {
    const entries: OmnibarRecentEntry[] = [
      { kind: 'file', path: 'docs/api', lastOpenedAt: '2026-04-20T00:00:00Z' },
      { kind: 'folder', path: 'docs', lastOpenedAt: '2026-04-19T00:00:00Z' },
    ];

    expect(
      rememberOmnibarRecent(entries, {
        kind: 'file',
        path: 'docs/api',
        lastOpenedAt: '2026-04-21T00:00:00Z',
      }),
    ).toEqual([
      { kind: 'file', path: 'docs/api', lastOpenedAt: '2026-04-21T00:00:00Z' },
      { kind: 'folder', path: 'docs', lastOpenedAt: '2026-04-19T00:00:00Z' },
    ]);
  });
});

describe('filterOmnibarRecents', () => {
  test('keeps only recents still present in the current corpus', () => {
    const entries: OmnibarRecentEntry[] = [
      { kind: 'file', path: 'docs/api', lastOpenedAt: '2026-04-21T00:00:00Z' },
      { kind: 'folder', path: 'docs', lastOpenedAt: '2026-04-20T00:00:00Z' },
    ];
    const validKeys = new Set([makeOmnibarRecentKey('folder', 'docs')]);

    expect(filterOmnibarRecents(entries, validKeys)).toEqual([
      { kind: 'folder', path: 'docs', lastOpenedAt: '2026-04-20T00:00:00Z' },
    ]);
  });
});
