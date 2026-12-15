import { describe, expect, test } from 'vitest';
import {
  DeadLinkEntrySchema,
  DeadLinkSourceSchema,
  DeadLinksSuccessSchema,
  HubEntrySchema,
  HubsSuccessSchema,
  OrphanEntrySchema,
  OrphansSuccessSchema,
} from './index.ts';

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';
const linked = (path: string, title: string) => ({ id: DOC_ID, path, title });
const resolvedHub = (count: number) => ({
  kind: 'document',
  target: 'index',
  ...linked('index.md', 'Index'),
  count,
});

describe('OrphanEntrySchema', () => {
  test('accepts a populated entry', () => {
    expect(OrphanEntrySchema.safeParse(linked('lonely.md', 'Lonely Page')).success).toBe(true);
  });
  test('accepts empty title (handler falls back to the document name for missing H1)', () => {
    expect(OrphanEntrySchema.safeParse(linked('lonely.md', '')).success).toBe(true);
  });
  test('rejects empty path', () => {
    expect(OrphanEntrySchema.safeParse(linked('', 'X')).success).toBe(false);
  });
});

describe('OrphansSuccessSchema', () => {
  test('parses an empty list', () => {
    expect(OrphansSuccessSchema.safeParse({ items: [], nextCursor: null }).success).toBe(true);
  });
  test('parses a populated list', () => {
    expect(
      OrphansSuccessSchema.safeParse({
        nextCursor: null,
        items: [linked('a.md', 'A'), linked('b.md', 'B')],
      }).success,
    ).toBe(true);
  });
  test('preserves unknown fields per .loose() forward-compat', () => {
    expect(
      OrphansSuccessSchema.safeParse({ items: [], nextCursor: null, extension: { future: true } })
        .success,
    ).toBe(true);
  });
});

describe('HubEntrySchema', () => {
  test('accepts a populated entry', () => {
    expect(HubEntrySchema.safeParse(resolvedHub(42)).success).toBe(true);
  });
  test('accepts count=0 (technically possible if a hub registers but loses backlinks)', () => {
    expect(HubEntrySchema.safeParse(resolvedHub(0)).success).toBe(true);
  });
  test('accepts a missing document and a folder target', () => {
    expect(
      HubEntrySchema.safeParse({ kind: 'missing_document', target: 'todo', count: 3 }).success,
    ).toBe(true);
    expect(
      HubEntrySchema.safeParse({ kind: 'folder', target: 'guides', path: 'guides', count: 2 })
        .success,
    ).toBe(true);
  });
  test('rejects negative count', () => {
    expect(HubEntrySchema.safeParse(resolvedHub(-1)).success).toBe(false);
  });
  test('rejects non-integer count', () => {
    expect(HubEntrySchema.safeParse(resolvedHub(1.5)).success).toBe(false);
  });
});

describe('HubsSuccessSchema', () => {
  test('parses an empty list', () => {
    expect(HubsSuccessSchema.safeParse({ items: [], nextCursor: null }).success).toBe(true);
  });
  test('parses a populated list', () => {
    expect(HubsSuccessSchema.safeParse({ nextCursor: null, items: [resolvedHub(5)] }).success).toBe(
      true,
    );
  });
});

describe('DeadLinkSourceSchema', () => {
  test('accepts a populated source', () => {
    expect(DeadLinkSourceSchema.safeParse(linked('alpha.md', 'Alpha')).success).toBe(true);
  });
  test('rejects a source without its document id', () => {
    expect(DeadLinkSourceSchema.safeParse({ path: 'alpha.md', title: 'Alpha' }).success).toBe(
      false,
    );
  });
});

describe('DeadLinkEntrySchema', () => {
  test('accepts populated sources array', () => {
    expect(
      DeadLinkEntrySchema.safeParse({
        target: 'missing',
        sources: [linked('alpha.md', 'Alpha')],
      }).success,
    ).toBe(true);
  });
  test('accepts empty sources array', () => {
    expect(DeadLinkEntrySchema.safeParse({ target: 'missing', sources: [] }).success).toBe(true);
  });
  test('rejects empty target', () => {
    expect(DeadLinkEntrySchema.safeParse({ target: '', sources: [] }).success).toBe(false);
  });
});

describe('DeadLinksSuccessSchema', () => {
  test('parses an empty list', () => {
    expect(DeadLinksSuccessSchema.safeParse({ items: [], nextCursor: null }).success).toBe(true);
  });
  test('parses a populated list', () => {
    expect(
      DeadLinksSuccessSchema.safeParse({
        nextCursor: null,
        items: [{ target: 'missing', sources: [linked('alpha.md', 'Alpha')] }],
      }).success,
    ).toBe(true);
  });
});
