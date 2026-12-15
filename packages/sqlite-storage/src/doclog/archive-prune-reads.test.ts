import { Buffer } from 'node:buffer';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { ArchiveGetResult, ArchiveStore } from '../archive/archive.ts';
import { SqliteHistoryStore } from '../history/history-store.ts';
import { encodeSqliteVersionId } from '../history/version-id.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';
import { replayDocState } from '../persistence/replay.ts';
import { type ArchivePruneRun, pruneArchive } from './archive-prune.ts';
import { DEFAULT_ARCHIVE_PRUNE_SETTINGS } from './archive-prune-settings.ts';
import { sealArchive } from './archive-seal.ts';
import { ArchivedReadGate } from './archived-reads.ts';
import { DEFAULT_HISTORY_WINDOW } from './history-window.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

async function writeLines(doc: SealDoc, lines: readonly string[], at = T0): Promise<void> {
  for (const line of lines) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, line);
      },
      { at },
    );
  }
}

async function seal(doc: SealDoc): Promise<void> {
  const run = await sealArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => T0,
  });
  if (run.outcome !== 'committed') throw new Error(`seal: ${run.outcome}`);
}

async function cutAt(doc: SealDoc, seq: number): Promise<ArchivePruneRun> {
  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq));
  return pruneArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    overBudget: true,
    now: () => T0,
  });
}

function historyOver(archive: ArchiveStore = fixture.archive): SqliteHistoryStore {
  return new SqliteHistoryStore({
    archivedReads: new ArchivedReadGate(),
    db: fixture.db,
    registry: fixture.registry,
    fence: { assertFenceTokenSync: () => undefined },
    archive,
  });
}

function countingArchive(inner: ArchiveStore): ArchiveStore & { gets(): number } {
  let gets = 0;
  return {
    state: 'on',
    put: (key, bytes, metadata, options) => inner.put(key, bytes, metadata, options),
    head: (key) => inner.head(key),
    get: async (key, range): Promise<ArchiveGetResult> => {
      gets += 1;
      return inner.get(key, range);
    },
    gets: () => gets,
  };
}

async function headLoad(doc: SealDoc): Promise<{ text: string; stateVector: string }> {
  const into = new Y.Doc();
  try {
    await replayDocState(fixture.db, into, doc.docId, doc.epoch);
    return {
      text: into.getText('source').toString(),
      stateVector: Buffer.from(Y.encodeStateVector(into)).toString('base64'),
    };
  } finally {
    into.destroy();
  }
}

async function readsOf(
  name: DocumentPath,
  doc: SealDoc,
  versions: readonly string[],
  archive?: ArchiveStore,
) {
  const store = historyOver(archive);
  const persistence = createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    db: fixture.db,
    registry: fixture.registry,
    archive: archive ?? fixture.archive,
  });
  const versionReads = [];
  for (const version of versions) {
    versionReads.push(await store.readVersionContent({ doc: name, version }));
  }
  return {
    head: await headLoad(doc),
    storedHead: await persistence.readStoredHead(name),
    versions: versionReads,
  };
}

test('rows below a cut leave the live log, and every read returns what it did before', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('pruned.md'));
  await writeLines(doc, ['one ', 'two ', 'three ', 'four ', 'five ', 'six ']);
  await seal(doc);
  await writeLines(doc, ['seven ', 'eight ']);
  const versions = [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => encodeSqliteVersionId(doc.epoch, seq));
  const before = await readsOf(storedDocumentPath('pruned.md'), doc, versions);
  expect(before.head.text).toBe('one two three four five six seven eight ');

  expect(await cutAt(doc, 6)).toMatchObject({ outcome: 'truncated', attempt: { cut: 6 }, rows: 6 });

  expect(await readsOf(storedDocumentPath('pruned.md'), doc, versions)).toEqual(before);
  const counting = countingArchive(fixture.archive);
  const above = [encodeSqliteVersionId(doc.epoch, 7), encodeSqliteVersionId(doc.epoch, 8)];
  expect((await readsOf(storedDocumentPath('pruned.md'), doc, above, counting)).versions).toEqual(
    before.versions.slice(6, 8),
  );
  expect(counting.gets()).toBe(0);
});

interface Writer {
  readonly actor: string;
  readonly session: string;
}

async function editsBy(doc: SealDoc, writer: Writer, timestamps: readonly number[]) {
  for (const at of timestamps) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, `${writer.actor}@${at} `);
      },
      { ...writer, at },
    );
  }
}

const ALICE_AT_HER_DESK = { actor: 'alice', session: 'desk' } satisfies Writer;

async function diffBaselines(
  history: SqliteHistoryStore,
  name: DocumentPath,
  entries: readonly { readonly version: string; readonly previousVersion: string | null }[],
): Promise<Map<string, string | null>> {
  const baselines = new Map<string, string | null>();
  for (const { version, previousVersion } of entries) {
    if (previousVersion === null) {
      baselines.set(version, null);
      continue;
    }
    const read = await history.readVersionContent({ doc: name, version: previousVersion });
    baselines.set(version, read.ok ? read.content : `unreadable (${read.reason})`);
  }
  return baselines;
}

async function alternatingAuthorsInFourEditingPeriods(name: DocumentPath) {
  const doc = await createSealDoc(fixture, name);
  const history = historyOver();
  const bob = { actor: 'bob', session: 'laptop' } satisfies Writer;
  await editsBy(doc, ALICE_AT_HER_DESK, [T0]);
  await editsBy(doc, bob, [T0 + 1_000]);
  await editsBy(doc, ALICE_AT_HER_DESK, [T0 + 2_000]);
  await editsBy(doc, bob, [T0 + 100_000]);
  await editsBy(doc, ALICE_AT_HER_DESK, [T0 + 200_000]);
  await editsBy(doc, bob, [T0 + 201_000]);
  await seal(doc);
  await editsBy(doc, ALICE_AT_HER_DESK, [T0 + 202_000]);
  await editsBy(doc, bob, [T0 + 300_000]);
  await editsBy(doc, ALICE_AT_HER_DESK, [T0 + 301_000]);
  return { doc, history };
}

test('versions pruned by row-block cuts read back from the archive within one block of replay', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('many-edits.md'));
  const lines = Array.from({ length: 40 }, (_, index) => `${index + 1} `);
  await writeLines(doc, lines);
  await fixture.db.transaction((tx) => {
    for (let seq = 4; seq < 40; seq += 4) writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq);
  });
  await seal(doc);
  const versions = Array.from({ length: 24 }, (_, index) =>
    encodeSqliteVersionId(doc.epoch, index + 1),
  );
  const before = await readsOf(storedDocumentPath('many-edits.md'), doc, versions);

  const cuts: number[] = [];
  for (;;) {
    const run = await pruneArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      now: () => T0,
      settings: {
        ...DEFAULT_ARCHIVE_PRUNE_SETTINGS,
        window: { ...DEFAULT_HISTORY_WINDOW, tailRows: 8 },
      },
    });
    if (run.outcome !== 'truncated') break;
    cuts.push(run.attempt.cut);
  }
  const store = new SqliteHistoryStore({
    archivedReads: new ArchivedReadGate(),
    db: fixture.db,
    registry: fixture.registry,
    fence: { assertFenceTokenSync: () => undefined },
    archive: fixture.archive,
    replayBound: 8,
  });
  const after = [];
  for (const version of versions) {
    after.push(
      await store.readVersionContent({ doc: storedDocumentPath('many-edits.md'), version }),
    );
  }

  expect(cuts).toEqual([8, 16, 24]);
  expect(after.map((read) => (read.ok ? read.content : read.reason))).toEqual(
    before.versions.map((read) => (read.ok ? read.content : read.reason)),
  );
  expect(after.filter((read) => read.ok && 'saturated' in read)).toEqual([]);
});

async function contentAtCut(
  history: SqliteHistoryStore,
  name: DocumentPath,
  doc: SealDoc,
  cut: number,
) {
  const read = await history.readVersionContent({
    doc: name,
    version: encodeSqliteVersionId(doc.epoch, cut),
  });
  return read.ok ? read.content : `unreadable (${read.reason})`;
}

test('after a cut, every complete entry diffs against the same content it did before and the period straddling the cut diffs from the cut', async () => {
  const { doc, history } = await alternatingAuthorsInFourEditingPeriods(
    storedDocumentPath('diffed.md'),
  );
  const listed = await history.listHistory({
    doc: storedDocumentPath('diffed.md'),
    limit: 20,
    offset: 0,
  });
  const before = await diffBaselines(history, storedDocumentPath('diffed.md'), listed.entries);
  expect(listed.entries.map((entry) => entry.version)).toEqual([
    encodeSqliteVersionId(doc.epoch, 9),
    encodeSqliteVersionId(doc.epoch, 7),
    encodeSqliteVersionId(doc.epoch, 4),
    encodeSqliteVersionId(doc.epoch, 3),
  ]);

  expect(await cutAt(doc, 6)).toMatchObject({ outcome: 'truncated', attempt: { cut: 6 } });

  const relisted = await history.listHistory({
    doc: storedDocumentPath('diffed.md'),
    limit: 20,
    offset: 0,
  });
  const straddling = encodeSqliteVersionId(doc.epoch, 7);
  expect(relisted.entries.map((entry) => [entry.version, entry.startedAt, entry.endedAt])).toEqual([
    [
      encodeSqliteVersionId(doc.epoch, 9),
      new Date(T0 + 300_000).toISOString(),
      new Date(T0 + 301_000).toISOString(),
    ],
    [straddling, new Date(T0 + 202_000).toISOString(), new Date(T0 + 202_000).toISOString()],
  ]);
  const atCut = await contentAtCut(history, storedDocumentPath('diffed.md'), doc, 6);
  expect(await diffBaselines(history, storedDocumentPath('diffed.md'), relisted.entries)).toEqual(
    new Map(
      relisted.entries.map((entry) => [
        entry.version,
        entry.version === straddling ? atCut : before.get(entry.version),
      ]),
    ),
  );
  expect(atCut).not.toBe(before.get(straddling));
});
