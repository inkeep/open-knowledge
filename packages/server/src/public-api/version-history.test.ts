import { DocumentVersionEntrySchema } from '@inkeep/openknowledge-core/public-api';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { describe, expect, test } from 'vitest';
import { versionPage } from './version-history.ts';

const PARENTS = { brainId: 'brain', documentId: 'document' };
const ALICE = { userId: 'usr_a', name: 'Alice Adams', image: null, email: 'alice@example.com' };
const BOB = { userId: 'usr_b', name: 'Bob Builder', image: null, email: 'bob@example.com' };

function entry(
  contributors: TimelineEntry['contributors'],
  extra: Partial<TimelineEntry> = {},
): TimelineEntry {
  return {
    version: 'e1.4',
    previousVersion: 'e1.1',
    startedAt: '2026-11-04T10:00:02.000Z',
    endedAt: '2026-11-04T10:00:41.000Z',
    rename: null,
    contributors,
    summaries: [],
    ...extra,
  };
}

describe('versionPage', () => {
  test('passes the period, each contributor person and software, and the version summaries through to the wire, and the schema accepts them', () => {
    const listing = {
      entries: [
        entry(
          [
            { createdBy: BOB, actor: null },
            { createdBy: ALICE, actor: { name: 'Claude Code' } },
            { createdBy: ALICE, actor: null },
            { createdBy: null, actor: { name: 'OpenKnowledge' } },
          ],
          { summaries: ['Fix typo'] },
        ),
      ],
      total: 1,
      hasMore: false,
    };

    const page = versionPage(listing, 0, PARENTS);

    expect(page.items[0]).toEqual({
      ...PARENTS,
      version: 'e1.4',
      previousVersion: 'e1.1',
      startedAt: '2026-11-04T10:00:02.000Z',
      endedAt: '2026-11-04T10:00:41.000Z',
      rename: null,
      contributors: [
        { createdBy: BOB, actor: null },
        { createdBy: ALICE, actor: { name: 'Claude Code' } },
        { createdBy: ALICE, actor: null },
        { createdBy: null, actor: { name: 'OpenKnowledge' } },
      ],
      summaries: ['Fix typo'],
    });
    expect(DocumentVersionEntrySchema.parse(page.items[0])).toEqual(page.items[0]);
  });

  test('carries a rename and a first period with no previous version', () => {
    const listing = {
      entries: [
        entry([{ createdBy: ALICE, actor: null }], {
          previousVersion: null,
          rename: { from: 'drafts/notes', to: 'notes' },
        }),
      ],
      total: 1,
      hasMore: false,
    };

    const page = versionPage(listing, 0, PARENTS);

    expect(page.items[0]).toMatchObject({
      previousVersion: null,
      rename: { from: 'drafts/notes', to: 'notes' },
    });
    expect(DocumentVersionEntrySchema.parse(page.items[0])).toEqual(page.items[0]);
  });
});
