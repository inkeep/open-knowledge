import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocumentListEntry } from '@inkeep/openknowledge-core';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { createContentFilter } from './content-filter.ts';
import {
  __getShowAllWalkStatsForTesting,
  __resetShowAllWalkStatsForTesting,
  DEFAULT_SHOWALL_MAX_ENTRIES,
  getShowAllMaxEntries,
  streamShowAllEntries,
  walkContentDirForShowAll,
} from './show-all-walk.ts';

const makeTempDir = createTempDirFactory(afterAll);

function makeFlatFixture(fileCount: number): string {
  const dir = realpathSync(makeTempDir('ok-showall-walk-'));
  for (let i = 0; i < fileCount; i++) {
    writeFileSync(join(dir, `file-${String(i).padStart(3, '0')}.md`), `# File ${i}\n`);
  }
  return dir;
}

async function walkFixture(dir: string, maxEntries: number) {
  const documents: DocumentListEntry[] = [];
  const { truncated } = await walkContentDirForShowAll({
    contentDir: dir,
    contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
    dirFilter: null,
    documents,
    maxEntries,
  });
  return { documents, truncated };
}

describe('getShowAllMaxEntries — env-parse fallback (QA-006)', () => {
  const KEY = 'OPENKNOWLEDGE_SHOWALL_MAX_ENTRIES';
  const prev = process.env[KEY];
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  test('unset → default 50000', () => {
    delete process.env[KEY];
    expect(getShowAllMaxEntries()).toBe(DEFAULT_SHOWALL_MAX_ENTRIES);
    expect(DEFAULT_SHOWALL_MAX_ENTRIES).toBe(50_000);
  });

  test('non-positive / non-numeric / empty input falls back to the default without throwing', () => {
    for (const bad of ['0', '-5', 'abc', '', '   ']) {
      process.env[KEY] = bad;
      expect(() => getShowAllMaxEntries()).not.toThrow();
      expect(getShowAllMaxEntries()).toBe(DEFAULT_SHOWALL_MAX_ENTRIES);
    }
  });

  test('a valid positive integer (incl. very large) is honored', () => {
    process.env[KEY] = '7';
    expect(getShowAllMaxEntries()).toBe(7);
    process.env[KEY] = '999999999';
    expect(getShowAllMaxEntries()).toBe(999_999_999);
  });

  test('scientific notation lifts to its integer value (operator tuning the cap upward must not silently collapse to 1)', () => {
    process.env[KEY] = '1e5';
    expect(getShowAllMaxEntries()).toBe(100_000);
    process.env[KEY] = '1.5e3';
    expect(getShowAllMaxEntries()).toBe(1_500);
    process.env[KEY] = '1e-5';
    expect(getShowAllMaxEntries()).toBe(DEFAULT_SHOWALL_MAX_ENTRIES);
    process.env[KEY] = '50000.5';
    expect(getShowAllMaxEntries()).toBe(DEFAULT_SHOWALL_MAX_ENTRIES);
  });
});

describe('walkContentDirForShowAll — entry-cap boundary honesty', () => {
  test('exactly-cap fixture is complete and NOT truncated (QA-003 lower edge)', async () => {
    const CAP = 4;
    const { documents, truncated } = await walkFixture(makeFlatFixture(CAP), CAP);
    expect(documents.length).toBe(CAP);
    expect(truncated).toBe(false);
  });

  test('cap+1 fixture truncates and the count never exceeds the cap (QA-003 upper edge)', async () => {
    const CAP = 4;
    const { documents, truncated } = await walkFixture(makeFlatFixture(CAP + 1), CAP);
    expect(truncated).toBe(true);
    expect(documents.length).toBe(CAP);
    expect(documents.length).toBeLessThanOrEqual(CAP);
  });

  test('well-over-cap fixture truncates with a bounded, positive count (QA-007 / AC1)', async () => {
    const CAP = 5;
    const { documents, truncated } = await walkFixture(makeFlatFixture(25), CAP);
    expect(truncated).toBe(true);
    expect(documents.length).toBe(CAP);
    expect(documents.length).toBeGreaterThan(0);
  });

  test('default cap leaves a small fixture complete and untruncated (QA-008 / AC2)', async () => {
    const { documents, truncated } = await walkFixture(
      makeFlatFixture(25),
      DEFAULT_SHOWALL_MAX_ENTRIES,
    );
    expect(truncated).toBe(false);
    expect(documents.length).toBe(25);
    const documentPaths = documents.filter((e) => e.kind === 'document').map((e) => e.documentPath);
    expect(documentPaths).toContain('file-000.md');
    expect(documentPaths).toContain('file-024.md');
  });

  test('cap consumed by a folder entry short-circuits the recursive descent', async () => {
    const dir = realpathSync(makeTempDir('ok-showall-nested-'));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'a.md'), '# A\n');
    writeFileSync(join(dir, 'sub', 'b.md'), '# B\n');
    const { documents, truncated } = await walkFixture(dir, 1);
    expect(truncated).toBe(true);
    expect(documents.length).toBe(1);
    expect(documents[0]?.kind).toBe('folder');
  });
});

describe('walkContentDirForShowAll — abort-on-disconnect (PRD-6854)', () => {
  async function walkWithSignal(dir: string, signal: AbortSignal) {
    const documents: DocumentListEntry[] = [];
    const { truncated } = await walkContentDirForShowAll({
      contentDir: dir,
      contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
      dirFilter: null,
      documents,
      maxEntries: DEFAULT_SHOWALL_MAX_ENTRIES,
      signal,
    });
    return { documents, truncated };
  }

  test('an already-aborted signal pushes zero entries and records the abort', async () => {
    __resetShowAllWalkStatsForTesting();
    const controller = new AbortController();
    controller.abort();
    const { documents, truncated } = await walkWithSignal(makeFlatFixture(10), controller.signal);
    expect(documents.length).toBe(0);
    expect(truncated).toBe(false);
    const stats = __getShowAllWalkStatsForTesting();
    expect(stats.invocations).toBe(1);
    expect(stats.aborts).toBe(1);
  });

  test('aborting mid-walk halts traversal before the full tree is enumerated', async () => {
    __resetShowAllWalkStatsForTesting();
    const TOTAL = 20;
    const controller = new AbortController();
    const dir = makeFlatFixture(TOTAL);
    const documents: DocumentListEntry[] = [];
    const generator = streamShowAllEntries({
      contentDir: dir,
      contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
      dirFilter: null,
      maxEntries: DEFAULT_SHOWALL_MAX_ENTRIES,
      signal: controller.signal,
    });
    const first = await generator.next();
    if (!first.done) documents.push(first.value);
    controller.abort();
    const final = await generator.next();
    expect(final.done).toBe(true);
    expect(documents.length).toBeGreaterThan(0);
    expect(documents.length).toBeLessThan(TOTAL);
    const stats = __getShowAllWalkStatsForTesting();
    expect(stats.invocations).toBe(1);
    expect(stats.aborts).toBe(1);
  });

  test('a never-aborted signal completes the full walk and records no abort', async () => {
    __resetShowAllWalkStatsForTesting();
    const controller = new AbortController();
    const { documents, truncated } = await walkWithSignal(makeFlatFixture(8), controller.signal);
    expect(documents.length).toBe(8);
    expect(truncated).toBe(false);
    const stats = __getShowAllWalkStatsForTesting();
    expect(stats.invocations).toBe(1);
    expect(stats.aborts).toBe(0);
  });
});

describe('walkContentDirForShowAll — start directory containment', () => {
  test('a path whose start directory is a symlink out of the content dir lists nothing', async () => {
    const outside = realpathSync(makeTempDir('ok-showall-outside-'));
    writeFileSync(join(outside, 'secret.md'), '# Secret\n');
    const dir = makeFlatFixture(1);
    symlinkSync(outside, join(dir, 'escape'));
    const documents: DocumentListEntry[] = [];
    const { truncated } = await walkContentDirForShowAll({
      contentDir: dir,
      contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
      dirFilter: 'escape',
      documents,
      maxEntries: 100,
    });
    expect(truncated).toBe(false);
    expect(documents).toEqual([]);
  });

  test('a path whose start directory is a symlink inside the content dir is walked', async () => {
    const dir = makeFlatFixture(0);
    mkdirSync(join(dir, 'real'));
    writeFileSync(join(dir, 'real', 'note.md'), '# Note\n');
    symlinkSync(join(dir, 'real'), join(dir, 'alias'));
    const documents: DocumentListEntry[] = [];
    await walkContentDirForShowAll({
      contentDir: dir,
      contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
      dirFilter: 'alias',
      documents,
      maxEntries: 100,
    });
    expect(documents.map((entry) => entry.documentPath)).toEqual(['alias/note.md']);
  });

  test('a path that does not exist lists nothing', async () => {
    const dir = makeFlatFixture(1);
    const documents: DocumentListEntry[] = [];
    await walkContentDirForShowAll({
      contentDir: dir,
      contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
      dirFilter: 'missing',
      documents,
      maxEntries: 100,
    });
    expect(documents).toEqual([]);
  });
});
