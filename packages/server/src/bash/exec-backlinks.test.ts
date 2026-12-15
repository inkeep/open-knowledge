import { expect, test, vi } from 'vitest';
import { LinkIndexBuildingError } from '../link-graph-errors.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { CatalogSnapshotEntry } from '../storage/providers.ts';
import { linkGraphBacklinks } from './exec-backlinks.ts';

const NAMES = ['wine/rhone', 'wine/README', 'wine/napa', 'wine/bordeaux', 'notes/other'];

function catalogOf(names: readonly string[]): () => CatalogSnapshotEntry[] {
  return () =>
    names.map((name, index) => ({
      id: `doc-${index}` as CatalogSnapshotEntry['id'],
      name,
      suffix: '.md',
      canonicalPath: `${name}.md`,
    }));
}

function graphOf(backlinks: Record<string, string[]>): LinkGraphReads {
  return {
    backlinks: async (docName: string) => {
      const sources = backlinks[docName];
      if (sources === undefined) throw new Error(`no graph entry for ${docName}`);
      return {
        items: sources.map((source) => ({
          id: `doc-${source}`,
          path: `${source}.md`,
          title: source,
          anchor: null,
        })),
        unindexedDocuments: [],
        unindexedDocumentCount: 0,
      };
    },
  } as unknown as LinkGraphReads;
}

test('link-graph backlinks answer catalog paths and leave out the target itself', async () => {
  const find = linkGraphBacklinks(
    graphOf({ 'wine/bordeaux': ['wine/rhone', 'wine/bordeaux', 'wine/README', 'wine/rhone'] }),
    catalogOf(NAMES),
  );
  expect(await find(['wine/bordeaux'])).toEqual(
    new Map([['wine/bordeaux', ['wine/README.md', 'wine/rhone.md']]]),
  );
});

test('a failed link-graph read answers no backlinks without reading the catalog', async () => {
  let catalogReads = 0;
  const find = linkGraphBacklinks(graphOf({ 'wine/bordeaux': ['wine/rhone'] }), () => {
    catalogReads += 1;
    return catalogOf(NAMES)();
  });
  expect(await find(['wine/bordeaux', 'wine/missing'])).toBeUndefined();
  expect(catalogReads).toBe(0);
});

test.each([
  {
    label: 'logs one building refusal at info, without a warning',
    failure: () => new LinkIndexBuildingError(2),
    level: 'info',
    message: 'link index is building; backlinks not computed',
  },
  {
    label: 'logs one unexpected read failure as a warning',
    failure: () => new Error('link tables unreadable'),
    level: 'warn',
    message: 'link graph backlinks read failed; backlinks not computed',
  },
] as const)(
  'one exec with several targets reads once and $label',
  async ({ failure, level, message }) => {
    const logged = { info: vi.fn(), warn: vi.fn() };
    const previous = setRuntimeLoggerFactory(() => ({
      error: vi.fn(),
      warn: logged.warn,
      info: logged.info,
      debug: vi.fn(),
    }));
    let reads = 0;
    const refusing = {
      backlinks: async () => {
        reads += 1;
        throw failure();
      },
    } as unknown as LinkGraphReads;
    try {
      const find = linkGraphBacklinks(refusing, catalogOf(NAMES));
      expect(await find(['wine/bordeaux', 'wine/rhone', 'wine/napa'])).toBeUndefined();
    } finally {
      setRuntimeLoggerFactory(previous);
    }
    expect(reads).toBe(1);
    const other = level === 'info' ? logged.warn : logged.info;
    expect(
      logged[level].mock.calls.map(([data, text]) => [(data as { target: string }).target, text]),
    ).toEqual([['wine/bordeaux', message]]);
    expect(other).not.toHaveBeenCalled();
  },
);
