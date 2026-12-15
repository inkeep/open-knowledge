import { AsyncLocalStorage } from 'node:async_hooks';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type OperationTracing,
  withOperationTracing,
} from '@inkeep/openknowledge-server/operation-tracing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ARCHIVE_UNAVAILABLE, type ArchiveStore } from '../archive/archive.ts';
import { pruneArchive } from './archive-prune.ts';
import { runArchivePrunePass } from './archive-prune-pass.ts';
import { sealArchive } from './archive-seal.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import { readLogHead } from './log-state.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';
import { runSealPass } from './seal-pass.ts';

interface RecordedSpan {
  name: string;
  parent: string | undefined;
  attributes: Record<string, string | number | boolean>;
  ended: number;
}

function recorder() {
  const spans: RecordedSpan[] = [];
  const active = new AsyncLocalStorage<RecordedSpan>();
  const tracing: OperationTracing = {
    startActiveSpan(name, callback) {
      const record: RecordedSpan = {
        name,
        parent: active.getStore()?.name,
        attributes: {},
        ended: 0,
      };
      spans.push(record);
      return active.run(record, () =>
        callback({
          setAttribute(key, value) {
            record.attributes[key] = value;
          },
          end() {
            record.ended += 1;
          },
        }),
      );
    },
  };
  return { spans, tracing };
}

let fixture: SealFixture;
beforeEach(async () => {
  fixture = await openSealFixture();
});
afterEach(() => {
  fixture.close();
});
const at = Date.UTC(2026, 9, 13);

function seal(doc: SealDoc, options: { archive?: ArchiveStore; encode?: () => never } = {}) {
  return sealArchive({
    db: fixture.db,
    archive: options.archive ?? fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => at + 1,
    ...(options.encode === undefined ? {} : { deps: { encode: options.encode } }),
  });
}

async function sealedWithKeyframe(name: DocumentPath): Promise<SealDoc> {
  const doc = await createSealDoc(fixture, name);
  await appendEdit(fixture, doc, (source) => source.getText('source').insert(0, 'old content'), {
    at,
  });
  expect((await seal(doc)).outcome).toBe('committed');
  await fixture.db.transaction((tx) =>
    writeReplayedKeyframe(tx, doc.docId, doc.epoch, readLogHead(tx, doc.docId, doc.epoch)),
  );
  return doc;
}

function prune(doc: SealDoc, mode: 'prune' | 'dry-run', archive: ArchiveStore = fixture.archive) {
  return pruneArchive({
    db: fixture.db,
    archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    overBudget: true,
    now: () => at + 2,
    mode,
  });
}

test('seal exports its outcome and work sizes without document content', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('private-document.md'));
  try {
    await appendEdit(
      fixture,
      doc,
      (source) => source.getText('source').insert(0, 'private-content'),
      { at },
    );
    const { spans, tracing } = recorder();
    const result = await withOperationTracing(tracing, () => seal(doc));
    expect(result.outcome).toBe('committed');
    expect(spans.map((span) => [span.name, span.parent])).toEqual([['doclog.seal', undefined]]);
    expect(spans[0]).toMatchObject({
      ended: 1,
      attributes: {
        'ok.doclog_result': 'committed',
        'ok.rows': 1,
        'ok.parts': 1,
        'ok.bytes': expect.any(Number),
        'ok.duration_ms': expect.any(Number),
      },
    });
    expect(JSON.stringify(spans)).not.toMatch(/private-document|private-content/);
  } finally {
    doc.source.destroy();
  }
});

test.each(['prune', 'dry-run'] as const)(
  'prune exports its %s outcome, mode and work sizes',
  async (mode) => {
    const doc = await sealedWithKeyframe(storedDocumentPath('prune-trace.md'));
    try {
      const { spans, tracing } = recorder();
      const result = await withOperationTracing(tracing, () => prune(doc, mode));
      expect(result.outcome).toBe(mode === 'prune' ? 'truncated' : 'verified');
      expect(spans.map((span) => span.name)).toEqual(['doclog.prune']);
      expect(spans[0]).toMatchObject({
        ended: 1,
        attributes: {
          'ok.doclog_result': result.outcome,
          'ok.doclog_mode': mode,
          'ok.duration_ms': expect.any(Number),
        },
      });
      if (result.outcome === 'truncated')
        expect(spans[0]?.attributes).toMatchObject({
          'ok.rows': result.rows,
          'ok.bytes': result.bytes,
        });
    } finally {
      doc.source.destroy();
    }
  },
);

test('a thrown encode error closes the seal span and preserves the original error', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('failure-trace.md'));
  try {
    await appendEdit(fixture, doc, (source) => source.getText('source').insert(0, 'content'), {
      at,
    });
    const { spans, tracing } = recorder();
    const error = new RangeError('private failure details');
    await expect(
      withOperationTracing(tracing, () =>
        seal(doc, {
          encode: () => {
            throw error;
          },
        }),
      ),
    ).rejects.toBe(error);
    expect(spans.find((span) => span.name === 'doclog.seal')).toMatchObject({
      ended: 1,
      attributes: { 'ok.outcome': 'error', 'ok.error_kind': 'range' },
    });
    expect(JSON.stringify(spans)).not.toContain('private failure details');
  } finally {
    doc.source.destroy();
  }
});

test('an archive that cannot answer is a refused prune span', async () => {
  const doc = await sealedWithKeyframe(storedDocumentPath('unavailable-trace.md'));
  try {
    const { spans, tracing } = recorder();
    const result = await withOperationTracing(tracing, () =>
      prune(doc, 'prune', {
        state: 'on',
        get: (...args) => fixture.archive.get(...args),
        head: async () => ARCHIVE_UNAVAILABLE,
        put: (...args) => fixture.archive.put(...args),
      }),
    );
    expect(result.outcome).toBe('unavailable');
    expect(spans[0]).toMatchObject({
      ended: 1,
      attributes: { 'ok.doclog_result': 'unavailable', 'ok.outcome': 'refused' },
    });
  } finally {
    doc.source.destroy();
  }
});

test('idle maintenance passes still expose scheduling duration', async () => {
  const { spans, tracing } = recorder();
  const options = {
    db: fixture.db,
    archive: fixture.archive,
    brainId: fixture.brainId,
    leaseKey: fixture.brainId,
  };
  await withOperationTracing(tracing, async () => {
    expect((await runSealPass(options)).outcome).toBe('idle');
    expect((await runArchivePrunePass({ ...options, mode: 'seal-and-prune' })).prune.outcome).toBe(
      'idle',
    );
  });
  expect(spans.map((span) => span.name)).toEqual(['doclog.seal.pass', 'doclog.prune.pass']);
  for (const span of spans)
    expect(span).toMatchObject({
      ended: 1,
      attributes: { 'ok.doclog_result': 'idle', 'ok.duration_ms': expect.any(Number) },
    });
});

test('a seal pass the archive answers unavailable is a refused pass span', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('backed-off-pass.md'));
  try {
    await appendEdit(fixture, doc, (source) => source.getText('source').insert(0, 'content'), {
      at,
    });
    const { spans, tracing } = recorder();
    const result = await withOperationTracing(tracing, () =>
      runSealPass({
        db: fixture.db,
        archive: {
          state: 'on',
          put: async () => ARCHIVE_UNAVAILABLE,
          head: (...args) => fixture.archive.head(...args),
          get: (...args) => fixture.archive.get(...args),
        },
        brainId: fixture.brainId,
        leaseKey: fixture.brainId,
        thresholds: { pendingBytes: 1, idleMs: 0, idleMinBytes: 0, maxWaitMs: 0 },
        now: () => at + 1,
      }),
    );
    expect(result.outcome).toBe('backed-off');
    expect(spans.find((span) => span.name === 'doclog.seal.pass')).toMatchObject({
      ended: 1,
      attributes: { 'ok.doclog_result': 'backed-off', 'ok.outcome': 'refused' },
    });
  } finally {
    doc.source.destroy();
  }
});
