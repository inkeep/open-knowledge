import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test, vi } from 'vitest';
import { LinkIndexBuildingError } from '../link-graph-errors.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { linkGraphBacklinks } from './exec-backlinks.ts';

function graphOf(backlinks: Record<string, string[]>): Pick<LinkGraphReads, 'backlinkPaths'> {
  return {
    backlinkPaths: async (path: string) => {
      const sources = backlinks[path];
      if (sources === undefined) throw new Error(`no graph entry for ${path}`);
      return sources;
    },
  };
}

test('link-graph backlinks answer catalog paths and leave out the target itself', async () => {
  const find = linkGraphBacklinks(
    graphOf({
      'wine/bordeaux.md': ['wine/rhone.md', 'wine/bordeaux.md', 'wine/README.md', 'wine/rhone.md'],
    }),
  );
  expect(await find([storedDocumentPath('wine/bordeaux.md')])).toEqual(
    new Map([['wine/bordeaux.md', ['wine/README.md', 'wine/rhone.md']]]),
  );
});

test('a failed link-graph read answers no backlinks', async () => {
  const find = linkGraphBacklinks(graphOf({ 'wine/bordeaux.md': ['wine/rhone.md'] }));
  expect(
    await find([storedDocumentPath('wine/bordeaux.md'), storedDocumentPath('wine/missing.md')]),
  ).toBeUndefined();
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
      backlinkPaths: async () => {
        reads += 1;
        throw failure();
      },
    };
    try {
      const find = linkGraphBacklinks(refusing);
      expect(
        await find([
          storedDocumentPath('wine/bordeaux.md'),
          storedDocumentPath('wine/rhone.md'),
          storedDocumentPath('wine/napa.md'),
        ]),
      ).toBeUndefined();
    } finally {
      setRuntimeLoggerFactory(previous);
    }
    expect(reads).toBe(1);
    const other = level === 'info' ? logged.warn : logged.info;
    expect(
      logged[level].mock.calls.map(([data, text]) => [(data as { target: string }).target, text]),
    ).toEqual([['wine/bordeaux.md', message]]);
    expect(other).not.toHaveBeenCalled();
  },
);
