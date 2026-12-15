import { describe, expect, test } from 'vitest';
import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { timelineHistory, withOlderPage } from '@/components/timeline-older-versions';

const [n, a, b, c, d, e] = ['f', 'a', 'b', 'c', 'd', 'e'].map((letter) =>
  editEntry(letter.repeat(40), `Author ${letter}`),
);
const extendedA = editEntry('9'.repeat(40), 'Author a, extended');

function shown(listing: {
  readonly entries: readonly { readonly version: string }[];
  readonly nextCursor: string | null;
}) {
  return {
    versions: listing.entries.map((entry) => entry.version),
    nextCursor: listing.nextCursor,
  };
}

describe('the timeline with older versions shown', () => {
  const firstPage = { entries: [a, b, c], nextCursor: 'after-c' };
  const loaded = withOlderPage(firstPage, { entries: [d, e], nextCursor: 'after-e' });

  test('appends an older page after the versions already shown and keeps its continuation', () => {
    expect(shown(timelineHistory(firstPage, loaded))).toEqual({
      versions: [a.version, b.version, c.version, d.version, e.version],
      nextCursor: 'after-e',
    });
  });

  test('keeps a version a newer one pushed off the first page', () => {
    expect(shown(timelineHistory({ entries: [n, a, b], nextCursor: 'after-b' }, loaded))).toEqual({
      versions: [n.version, a.version, b.version, c.version, d.version, e.version],
      nextCursor: 'after-e',
    });
  });

  test('takes the first page as it is now through its oldest version, so an extended editing period is listed once', () => {
    expect(
      shown(timelineHistory({ entries: [extendedA, b, c], nextCursor: 'after-c' }, loaded)),
    ).toEqual({
      versions: [extendedA.version, b.version, c.version, d.version, e.version],
      nextCursor: 'after-e',
    });
  });

  test('shows only the first page when its oldest version is not among the versions shown', () => {
    const newest = { entries: [editEntry('7'.repeat(40), 'Author 7')], nextCursor: 'after-7' };
    expect(shown(timelineHistory(newest, loaded))).toEqual(shown(newest));
  });

  test('shows only the first page once it holds the whole history', () => {
    const newest = { entries: [a, b], nextCursor: null };
    expect(shown(timelineHistory(newest, loaded))).toEqual(shown(newest));
  });
});
