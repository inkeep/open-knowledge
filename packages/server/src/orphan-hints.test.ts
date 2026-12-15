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
  docNames: readonly string[],
  backlinks: OrphanHintSources['backlinks'] = async () => ({ items: [] }),
  gate: WriteAdvisoryGate = createWriteAdvisoryGate(),
): OrphanHintSources {
  return { backlinks, docNames: () => docNames, gate };
}

describe('orphan hints for a written page', () => {
  test('a page nothing links to, in a folder with a hub, names the hub as a parent to link from', async () => {
    const hints = await computeOrphanHints(
      'notes/orphan',
      sources(['notes/README', 'notes/orphan', 'INDEX']),
    );
    expect(hints).toEqual([
      {
        type: 'orphan',
        parentCandidates: ['notes/README', 'INDEX'],
        message:
          'This doc has no backlinks yet. To make it discoverable, consider linking from a parent hub doc (index/overview files in the folder tree): [[notes/README]], [[INDEX]].',
      },
    ]);
  });

  test('a page another page already links to gets no hint', async () => {
    const backlinks = vi.fn(async () => ({ items: [{ source: 'notes/README' }] }));
    const hints = await computeOrphanHints(
      'notes/linked',
      sources(['notes/README', 'notes/linked'], backlinks),
    );
    expect(backlinks).toHaveBeenCalledWith('notes/linked');
    expect(hints).toBeUndefined();
  });

  test('a page with no hub in its folder or any folder above gets no hint and never reads the link index', async () => {
    const backlinks = vi.fn(async () => ({ items: [] }));
    expect(
      await computeOrphanHints('notes/solo', sources(['notes/solo', 'other/README'], backlinks)),
    ).toBeUndefined();
    expect(backlinks).not.toHaveBeenCalled();
  });

  test('an index that misses the write-advisory deadline defers the hint, and the next write skips the lookup while it is overdue', async () => {
    vi.useFakeTimers();
    const gate = createWriteAdvisoryGate();
    const backlinks = vi.fn(() => new Promise<{ items: [] }>(() => {}));

    const first = computeOrphanHints(
      'notes/orphan',
      sources(['notes/README', 'notes/orphan'], backlinks, gate),
    );
    await vi.advanceTimersByTimeAsync(WRITE_ADVISORY_DEADLINE_MS);
    expect(await first).toBeUndefined();

    const second = await computeOrphanHints(
      'notes/other',
      sources(['notes/README', 'notes/other'], backlinks, gate),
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

    expect(await computeOrphanHints('notes/orphan', failing)).toBeUndefined();
    expect(await computeOrphanHints('notes/orphan', failing)).toBeUndefined();

    expect(warned).toEqual([
      {
        data: { err: failure, advisory: 'orphan-hints', failuresSinceLastLine: 0 },
        message: WRITE_ADVISORY_FAILED_LOG,
      },
    ]);
  });

  test('a link index that is still being built withholds the hint without logging a failure', async () => {
    const building = sources(['notes/README', 'notes/orphan'], async () => {
      throw new LinkIndexBuildingError(45);
    });

    expect(await computeOrphanHints('notes/orphan', building)).toBeUndefined();
    expect(warned).toEqual([]);
  });

  test('a failure while choosing hub pages is accounted the same way as a failed lookup', async () => {
    const failure = new Error('listing failed');
    const hints = await computeOrphanHints('notes/orphan', {
      backlinks: async () => ({ items: [] }),
      docNames: () => {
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
    const hints = await computeOrphanHints('notes/orphan', {
      backlinks: async () => {
        throw new Error('Link index is shutting down.');
      },
      docNames: () => ['notes/README', 'notes/orphan'],
      gate: createWriteAdvisoryGate(),
    });
    expect(hints).toBeUndefined();
  });

  test('the system document gets no hint and never reads the link index', async () => {
    const backlinks = vi.fn(async () => ({ items: [] }));
    expect(await computeOrphanHints('__system__', sources(['README'], backlinks))).toBeUndefined();
    expect(backlinks).not.toHaveBeenCalled();
  });
});
