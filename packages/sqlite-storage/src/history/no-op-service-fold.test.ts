import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { SERVICE_ACTOR_NAME } from '@inkeep/openknowledge-core/utils/identity';
import {
  personActor,
  SYSTEM_ACTOR,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { ArchiveStore } from '../archive/archive.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { LOG_GAP_EVENT } from '../doclog/gaps.ts';
import { writeReplayedKeyframe } from '../doclog/keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from '../doclog/seal.test-helper.ts';
import * as payloads from '../persistence/payloads.ts';
import {
  createTestRebuildGuard,
  withTestRebuildGuard,
} from '../persistence/rebuild-guard.test-helper.ts';
import { RESIDUAL_ACTOR, RESIDUAL_DERIVE_SESSION } from '../writer-sessions.ts';
import { SqliteHistoryStore } from './history-store.ts';
import { encodeSqliteVersionId } from './version-id.ts';

const T0 = Date.UTC(2026, 10, 9, 9, 0, 0);
const FIVE_MINUTES = 300_000;
const PAGE = storedDocumentPath('page.md');
const PERSON = 'principal-person';

function creditedWriter({ createdBy, actor }: WriterCredit): string | undefined {
  return createdBy?.userId ?? actor?.name;
}

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

function historyOver(archive: ArchiveStore, foldVerdictLimit?: number): SqliteHistoryStore {
  return new SqliteHistoryStore({
    archivedReads: new ArchivedReadGate(),
    db: fixture.db,
    registry: fixture.registry,
    fence: { assertFenceTokenSync: () => undefined },
    archive,
    ...(foldVerdictLimit === undefined ? {} : { foldVerdictLimit }),
  });
}

function addLine(text: string) {
  return (source: Y.Doc) => {
    const target = source.getText('source');
    target.insert(target.length, text);
  };
}

function deriveParagraph(source: Y.Doc) {
  source.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
}

function asPerson(at: number) {
  return { actor: PERSON, session: 'tab-person', at, writer: personActor(PERSON) };
}

function asService(at: number) {
  return { actor: RESIDUAL_ACTOR, session: RESIDUAL_DERIVE_SESSION, at, writer: SYSTEM_ACTOR };
}

async function undecodable(doc: SealDoc, seq: number): Promise<void> {
  const [stored] = (
    await fixture.db.query<{ total_bytes: number }>(
      'SELECT total_bytes FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?',
      [doc.docId, doc.epoch, seq],
    )
  ).rows;
  if (!stored) throw new Error(`seq ${seq} is not stored`);
  await fixture.db.query(
    'UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ? AND epoch = ? AND seq = ?',
    [new Uint8Array(stored.total_bytes).fill(0xff), doc.docId, doc.epoch, seq],
  );
}

async function missing(doc: SealDoc, seq: number): Promise<void> {
  await fixture.db.query('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?', [
    doc.docId,
    doc.epoch,
    seq,
  ]);
}

function loggedEvents(): (event: string) => unknown[] {
  const logged: unknown[] = [];
  const keep = (data: unknown) => {
    logged.push(data);
  };
  const previous = setRuntimeLoggerFactory(() => ({
    error: keep,
    warn: keep,
    info: keep,
    debug: keep,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  return (event) =>
    logged.filter(
      (data) =>
        typeof data === 'object' && data !== null && 'event' in data && data.event === event,
    );
}

test('a re-derive whose stored row does not decode stays listed and another re-derive that changes nothing still folds', async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Second line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + 3 * FIVE_MINUTES));
  await undecodable(doc, 4);

  const { entries } = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });

  expect(entries.map((entry) => [entry.version, entry.contributors.map(creditedWriter)])).toEqual([
    [encodeSqliteVersionId(doc.epoch, 4), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 3), [PERSON]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ]);
  doc.source.destroy();
});

test('a re-derive below a keyframe whose stored row does not decode stays listed and a later re-derive above the keyframe still folds', async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Second line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + 3 * FIVE_MINUTES));
  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, 3));
  await undecodable(doc, 2);

  const { entries } = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });

  expect(entries.map((entry) => [entry.version, entry.contributors.map(creditedWriter)])).toEqual([
    [encodeSqliteVersionId(doc.epoch, 3), [PERSON]],
    [encodeSqliteVersionId(doc.epoch, 2), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ]);
  doc.source.destroy();
});

test("a person's period that leaves the page unchanged stays listed", async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(
    fixture,
    doc,
    (source) => source.getText('source').insert(0, 'x'),
    asPerson(T0 + FIVE_MINUTES),
  );
  await appendEdit(
    fixture,
    doc,
    (source) => source.getText('source').delete(0, 1),
    asPerson(T0 + FIVE_MINUTES + 1_000),
  );
  await appendEdit(fixture, doc, addLine('Later line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  const history = historyOver(fixture.archive);
  const unchanged = await history.readVersionContent({
    doc: PAGE,
    version: encodeSqliteVersionId(doc.epoch, 3),
  });
  expect(unchanged).toMatchObject({ ok: true, content: 'Person line.\n' });

  const { entries } = await history.listHistory({ doc: PAGE, limit: 50, offset: 0 });

  expect(entries.map((entry) => entry.version)).toEqual([
    encodeSqliteVersionId(doc.epoch, 4),
    encodeSqliteVersionId(doc.epoch, 3),
    encodeSqliteVersionId(doc.epoch, 1),
  ]);
  doc.source.destroy();
});

test('listing a quarantined page shows its service periods unfolded without rebuilding it', async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Later line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  const rebuild = createTestRebuildGuard();
  rebuild.quarantine(doc.docId, doc.epoch);
  const guarded = new SqliteHistoryStore({
    archivedReads: new ArchivedReadGate(),
    db: withTestRebuildGuard(fixture.db, rebuild.guard),
    registry: fixture.registry,
    fence: { assertFenceTokenSync: () => undefined },
    archive: fixture.archive,
  });
  const reads = vi.spyOn(payloads, 'readBinaryPayloadRange');
  onTestFinished(() => reads.mockRestore());

  const quarantined = await guarded.listHistory({ doc: PAGE, limit: 50, offset: 0 });

  expect(reads).not.toHaveBeenCalled();
  expect(quarantined.entries.map((entry) => entry.version)).toEqual([
    encodeSqliteVersionId(doc.epoch, 3),
    encodeSqliteVersionId(doc.epoch, 2),
    encodeSqliteVersionId(doc.epoch, 1),
  ]);
  expect(rebuild.refusals).toEqual([
    expect.objectContaining({ docId: doc.docId, caller: 'history-read', reason: 'quarantined' }),
  ]);
  reads.mockRestore();
  const unguarded = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });
  expect(unguarded.entries.map((entry) => entry.version)).toEqual([
    encodeSqliteVersionId(doc.epoch, 3),
    encodeSqliteVersionId(doc.epoch, 1),
  ]);
  doc.source.destroy();
});

test('a service period that changes the page stays listed below a later one that folds', async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, addLine('Service line.\n'), asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Second line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + 3 * FIVE_MINUTES));

  const { entries } = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });

  expect(entries.map((entry) => [entry.version, entry.contributors.map(creditedWriter)])).toEqual([
    [encodeSqliteVersionId(doc.epoch, 3), [PERSON]],
    [encodeSqliteVersionId(doc.epoch, 2), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ]);
  doc.source.destroy();
});

test('every listing folds each service period that changes nothing when the store remembers fewer fold verdicts than the page holds', async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Second line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + 3 * FIVE_MINUTES));
  const history = historyOver(fixture.archive, 1);
  const listed = async () =>
    (await history.listHistory({ doc: PAGE, limit: 50, offset: 0 })).entries.map((entry) => [
      entry.version,
      entry.contributors.map(creditedWriter),
    ]);
  const expected = [
    [encodeSqliteVersionId(doc.epoch, 3), [PERSON]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ];

  const first = await listed();
  const second = await listed();

  expect(first).toEqual(expected);
  expect(second).toEqual(expected);
  doc.source.destroy();
});

test('re-derives above a missing row stay listed and the listing reports the missing seq once', async () => {
  const eventsNamed = loggedEvents();
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, addLine('Second line.\n'), asPerson(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + 2 * FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Third line.\n'), asPerson(T0 + 3 * FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + 4 * FIVE_MINUTES));
  await missing(doc, 2);

  const { entries } = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });

  expect(entries.map((entry) => [entry.version, entry.contributors.map(creditedWriter)])).toEqual([
    [encodeSqliteVersionId(doc.epoch, 5), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 4), [PERSON]],
    [encodeSqliteVersionId(doc.epoch, 3), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ]);
  expect(eventsNamed(LOG_GAP_EVENT)).toEqual([
    {
      event: LOG_GAP_EVENT,
      docId: doc.docId,
      epoch: doc.epoch,
      firstMissingSeq: 2,
      source: 'history',
    },
  ]);
  expect(eventsNamed('history.no-op-fold-skipped')).toEqual([
    {
      event: 'history.no-op-fold-skipped',
      docId: doc.docId,
      epoch: doc.epoch,
      cause: 'gap',
      baselineSeq: 2,
      newestSeq: 3,
      periods: 2,
      firstMissingSeq: 2,
    },
  ]);
  doc.source.destroy();
});

test('a re-derive period missing a seq above its baseline stays listed and the listing reports the missing seq once', async () => {
  const eventsNamed = loggedEvents();
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES + 1_000));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES + 2_000));
  await missing(doc, 3);

  const { entries } = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });

  expect(entries.map((entry) => [entry.version, entry.contributors.map(creditedWriter)])).toEqual([
    [encodeSqliteVersionId(doc.epoch, 4), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ]);
  expect(eventsNamed(LOG_GAP_EVENT)).toEqual([
    {
      event: LOG_GAP_EVENT,
      docId: doc.docId,
      epoch: doc.epoch,
      firstMissingSeq: 3,
      source: 'history',
    },
  ]);
  expect(eventsNamed('history.no-op-fold-skipped')).toEqual([
    {
      event: 'history.no-op-fold-skipped',
      docId: doc.docId,
      epoch: doc.epoch,
      cause: 'gap',
      baselineSeq: 1,
      newestSeq: 4,
      periods: 1,
      firstMissingSeq: 3,
    },
  ]);
  doc.source.destroy();
});

test('a service period that changes the page stays listed above an earlier one that folds', async () => {
  const doc = await createSealDoc(fixture, PAGE);
  await appendEdit(fixture, doc, addLine('Person line.\n'), asPerson(T0));
  await appendEdit(fixture, doc, deriveParagraph, asService(T0 + FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Second line.\n'), asPerson(T0 + 2 * FIVE_MINUTES));
  await appendEdit(fixture, doc, addLine('Service line.\n'), asService(T0 + 3 * FIVE_MINUTES));

  const { entries } = await historyOver(fixture.archive).listHistory({
    doc: PAGE,
    limit: 50,
    offset: 0,
  });

  expect(entries.map((entry) => [entry.version, entry.contributors.map(creditedWriter)])).toEqual([
    [encodeSqliteVersionId(doc.epoch, 4), [SERVICE_ACTOR_NAME]],
    [encodeSqliteVersionId(doc.epoch, 3), [PERSON]],
    [encodeSqliteVersionId(doc.epoch, 1), [PERSON]],
  ]);
  doc.source.destroy();
});
