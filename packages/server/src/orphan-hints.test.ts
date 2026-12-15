import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LinkIndexBuildingError } from './link-graph-errors.ts';
import { computeOrphanHints, type OrphanHintSources } from './orphan-hints.ts';
import { setRuntimeLoggerFactory } from './runtime-logger.ts';
import {
  createWriteAdvisoryGate,
  WRITE_ADVISORY_DEADLINE_MS,
  WRITE_ADVISORY_FAILED_LOG,
  type WriteAdvisoryGate,
} from './write-advisory-gate.ts';

const warned: { data: unknown; message: string }[] = [];

beforeEach(() => {
  warned.length = 0;
  const ignore = () => {};
  setRuntimeLoggerFactory((name) => ({
    error: ignore,
    warn: (data, message) => {
      if (name === 'write-advisory') warned.push({ data, message });
    },
    info: ignore,
    debug: ignore,
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

function sources(
  paths: readonly string[],
  backlinks: OrphanHintSources['backlinks'] = async () => ({ items: [] }),
  gate: WriteAdvisoryGate = createWriteAdvisoryGate(),
): OrphanHintSources {
  return { backlinks, documents: () => paths.map(storedDocumentPath), gate };
}

describe('orphan hints for a written page', () => {
  test('a page nothing links to, in a folder with a hub, names the hub as a parent to link from', async () => {
    const hints = await computeOrphanHints(
      storedDocumentPath('notes/orphan.md'),
      sources(['notes/README.md', 'notes/orphan.md', 'INDEX.md']),
    );
    expect(hints).toEqual([
      {
        type: 'orphan',
        parentCandidates: ['notes/README.md', 'INDEX.md'],
        message:
          'This doc has no backlinks yet. To make it discoverable, consider linking from a parent hub doc (index/overview files in the folder tree): [[notes/README]], [[INDEX]].',
      },
    ]);
  });

  test('a page another page already links to gets no hint', async () => {
    const backlinks = vi.fn(async () => ({ items: [{ source: 'notes/README' }] }));
    const hints = await computeOrphanHints(
      storedDocumentPath('notes/linked.md'),
      sources(['notes/README.md', 'notes/linked.md'], backlinks),
    );
    expect(backlinks).toHaveBeenCalledWith('notes/linked.md');
    expect(hints).toBeUndefined();
  });

  test('a page with no hub in its folder or any folder above gets no hint and never reads the link index', async () => {
    const backlinks = vi.fn(async () => ({ items: [] }));
    expect(
      await computeOrphanHints(
        storedDocumentPath('notes/solo.md'),
        sources(['notes/solo.md', 'other/README.md'], backlinks),
      ),
    ).toBeUndefined();
    expect(backlinks).not.toHaveBeenCalled();
  });

  test('an index that misses the write-advisory deadline defers the hint, and the next write skips the lookup while it is overdue', async () => {
    vi.useFakeTimers();
    const gate = createWriteAdvisoryGate();
    const backlinks = vi.fn(() => new Promise<{ items: [] }>(() => {}));

    const first = computeOrphanHints(
      storedDocumentPath('notes/orphan.md'),
      sources(['notes/README.md', 'notes/orphan.md'], backlinks, gate),
    );
    await vi.advanceTimersByTimeAsync(WRITE_ADVISORY_DEADLINE_MS);
    expect(await first).toBeUndefined();

    const second = await computeOrphanHints(
      storedDocumentPath('notes/other.md'),
      sources(['notes/README.md', 'notes/other.md'], backlinks, gate),
    );
    expect(second).toBeUndefined();
    expect(backlinks).toHaveBeenCalledTimes(1);
  });

  test('a lookup that fails defers the hint, counts the failure and logs the error once per interval', async () => {
    const gate = createWriteAdvisoryGate();
    const failure = new Error('Link index is rebuilding.');
    const failing = sources(
      ['notes/README', 'notes/orphan'],
      async () => {
        throw failure;
      },
      gate,
    );

    expect(
      await computeOrphanHints(storedDocumentPath('notes/orphan.md'), failing),
    ).toBeUndefined();
    expect(
      await computeOrphanHints(storedDocumentPath('notes/orphan.md'), failing),
    ).toBeUndefined();

    expect(warned).toEqual([
      {
        data: { err: failure, advisory: 'orphan-hints', failuresSinceLastLine: 0 },
        message: WRITE_ADVISORY_FAILED_LOG,
      },
    ]);
  });

  test('a link index that is still being built withholds the hint without logging a failure', async () => {
    const building = sources(['notes/README.md', 'notes/orphan.md'], async () => {
      throw new LinkIndexBuildingError(45);
    });

    expect(
      await computeOrphanHints(storedDocumentPath('notes/orphan.md'), building),
    ).toBeUndefined();
    expect(warned).toEqual([]);
  });

  test('a failure while choosing hub pages is accounted the same way as a failed lookup', async () => {
    const failure = new Error('listing failed');
    const hints = await computeOrphanHints(storedDocumentPath('notes/orphan.md'), {
      backlinks: async () => ({ items: [] }),
      documents: () => {
        throw failure;
      },
      gate: createWriteAdvisoryGate(),
    });
    expect(hints).toBeUndefined();
    expect(warned).toEqual([
      {
        data: { err: failure, advisory: 'orphan-hints', failuresSinceLastLine: 0 },
        message: WRITE_ADVISORY_FAILED_LOG,
      },
    ]);
  });

  test('a default-constructed gate answers no hint for a lookup that throws', async () => {
    const hints = await computeOrphanHints(storedDocumentPath('notes/orphan.md'), {
      backlinks: async () => {
        throw new Error('Link index is shutting down.');
      },
      documents: () => [
        storedDocumentPath('notes/README.md'),
        storedDocumentPath('notes/orphan.md'),
      ],
      gate: createWriteAdvisoryGate(),
    });
    expect(hints).toBeUndefined();
  });
});
