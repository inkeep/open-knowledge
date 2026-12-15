import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { OBJECT_MAX_UNCOMPRESSED_BYTES } from '../archive/object-codec.ts';
import { replayContiguousInTransaction } from '../persistence/replay.ts';
import { pruneArchive } from './archive-prune.ts';
import { applyArchiveRead, planArchiveRead } from './archive-read.ts';
import { sealArchive } from './archive-seal.ts';
import { runCleanupPass } from './cleanup-pass.ts';
import { writeReplayedKeyframe } from './keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const opened: { fixture: SealFixture; doc: SealDoc }[] = [];

afterEach(() => {
  for (const { fixture, doc } of opened.splice(0)) {
    doc.source.destroy();
    fixture.close();
  }
});

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function textOf(next: () => number, length: number): string {
  let text = '';
  for (let index = 0; index < length; index++)
    text += String.fromCharCode(97 + Math.floor(next() * 26));
  return text;
}

async function logPositions(fixture: SealFixture, doc: SealDoc) {
  const row = (
    await fixture.db.query<{
      head_seq: number;
      archived_through: number;
      truncated_through: number;
    }>(
      'SELECT head_seq, archived_through, truncated_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc.docId, doc.epoch],
    )
  ).rows[0];
  return {
    head: Number(row?.head_seq),
    archived: Number(row?.archived_through),
    truncated: Number(row?.truncated_through),
  };
}

async function readBack(fixture: SealFixture, doc: SealDoc, seq: number, truncated: number) {
  const into = new Y.Doc();
  try {
    if (seq > truncated) {
      const replay = await fixture.db.transaction((tx) =>
        replayContiguousInTransaction(tx, into, doc.docId, doc.epoch, seq),
      );
      if (!replay.ok) return { ok: false as const, source: 'local', detail: replay };
      return { ok: true as const, text: into.getText('source').toString() };
    }
    const planned = await fixture.db.transaction((tx) =>
      planArchiveRead(tx, doc.docId, doc.epoch, seq),
    );
    if (!planned.ok) return { ok: false as const, source: 'archive', detail: planned };
    const applied = await applyArchiveRead(fixture.archive, planned.plan, into);
    if (!applied.ok) return { ok: false as const, source: 'archive', detail: applied };
    return { ok: true as const, text: into.getText('source').toString() };
  } finally {
    into.destroy();
  }
}

async function localContent(fixture: SealFixture, doc: SealDoc) {
  const row = (
    await fixture.db.query<{ rows: number; keyframes: number }>(
      `SELECT (SELECT COUNT(*) FROM doc_updates WHERE doc_id = ?) AS rows,
              (SELECT COUNT(*) FROM doc_keyframes WHERE doc_id = ?) AS keyframes`,
      [doc.docId, doc.docId],
    )
  ).rows[0];
  return { rows: Number(row?.rows), keyframes: Number(row?.keyframes) };
}

async function cleanUpDeleted(
  fixture: SealFixture,
  doc: SealDoc,
  name: DocumentPath,
  clock: { value: number },
): Promise<number> {
  const pass = () =>
    runCleanupPass({
      db: fixture.db,
      archive: fixture.archive,
      files: { deleteStoredFile: async () => ({ ok: true }) },
      brainId: fixture.brainId,
      leaseKey: fixture.brainId,
      now: () => clock.value,
    });
  expect((await pass()).run).toEqual({ outcome: 'idle' });
  const deleted = await fixture.registry.delete({
    scope: 'doc',
    path: name,
    attribution: { actor: 'tester', session: 'history', summary: undefined },
  });
  expect(deleted.ok).toBe(true);
  clock.value += CLOUD_TRASH_LIFETIME_MS;
  let erased = 0;
  for (let round = 0; round < 50; round++) {
    const result = await pass();
    if (result.run.outcome === 'idle') return erased;
    expect(result.run).toMatchObject({ outcome: 'ran', docId: doc.docId });
    if (result.run.outcome === 'ran' && result.run.run.outcome === 'erased') erased += 1;
  }
  throw new Error(`the cleanup pass never went idle for ${name}`);
}

async function runHistory(seed: number, withHugeRow: boolean): Promise<void> {
  const clock = { value: 1 };
  const fixture = await openSealFixture({ now: () => clock.value, deletedDocCleanup: true });
  const doc = await createSealDoc(fixture, storedDocumentPath(`history-${seed}.md`));
  opened.push({ fixture, doc });
  const live = await createSealDoc(fixture, storedDocumentPath(`live-${seed}.md`));
  opened.push({ fixture, doc: live });
  for (const text of ['one', 'two', 'three']) {
    await appendEdit(fixture, live, (source) => source.getText('source').insert(0, text));
  }
  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, live.docId, live.epoch, 3));
  const liveBefore = await localContent(fixture, live);
  const next = random(seed);
  const texts = [''];
  const edits = 24 + Math.floor(next() * 16);
  const hugeAt = withHugeRow ? 3 + Math.floor(next() * 10) : -1;
  for (let edit = 1; edit <= edits; edit++) {
    const size =
      edit === hugeAt
        ? OBJECT_MAX_UNCOMPRESSED_BYTES + 777
        : next() < 0.15
          ? 100_000 + Math.floor(next() * 200_000)
          : 50 + Math.floor(next() * 3000);
    await appendEdit(fixture, doc, (source) => {
      const text = source.getText('source');
      if (text.length > 0 && next() < 0.4) {
        const at = Math.floor(next() * text.length);
        text.delete(at, Math.min(text.length - at, Math.floor(next() * 2000)));
      }
      text.insert(Math.floor(next() * (text.length + 1)), textOf(next, size));
    });
    texts.push(doc.source.getText('source').toString());
    if (next() < 0.3) {
      await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, edit));
    }
    if (next() < 0.35) {
      for (;;) {
        const sealed = await sealArchive({
          db: fixture.db,
          archive: fixture.archive,
          leaseKey: fixture.brainId,
          docId: doc.docId,
          epoch: doc.epoch,
          now: () => edit,
        });
        if (sealed.outcome !== 'committed') break;
      }
      for (let cut = 0; cut < 3; cut++) {
        const pruned = await pruneArchive({
          db: fixture.db,
          archive: fixture.archive,
          leaseKey: fixture.brainId,
          docId: doc.docId,
          epoch: doc.epoch,
          overBudget: next() < 0.7,
          now: () => edit,
        });
        if (pruned.outcome !== 'truncated') break;
      }
    }
  }
  const { head, truncated } = await logPositions(fixture, doc);
  expect(head).toBe(edits);
  expect(truncated).toBeGreaterThan(0);
  for (let seq = 1; seq <= head; seq++) {
    const read = await readBack(fixture, doc, seq, truncated);
    expect({ seed, seq, read: read.ok ? read.text === texts[seq] : read }).toEqual({
      seed,
      seq,
      read: true,
    });
  }
  clock.value = edits + 1;
  expect(await cleanUpDeleted(fixture, doc, storedDocumentPath(`history-${seed}.md`), clock)).toBe(
    1,
  );
  expect(await localContent(fixture, doc)).toEqual({ rows: 0, keyframes: 0 });
  expect(
    await fixture.db.transaction(
      (tx) => tx.query('SELECT 1 FROM docs WHERE doc_id = ?', [doc.docId]).rows.length,
    ),
  ).toBe(0);
  expect(await localContent(fixture, live)).toEqual(liveBefore);
  expect(liveBefore).toEqual({ rows: 3, keyframes: 1 });
}

describe('archived history reads back after pruning', () => {
  test.each([11, 23, 37, 41, 59])(
    'every version of random history %i reads the same before and after its cuts',
    async (seed) => {
      await runHistory(seed, false);
    },
  );

  test('a history with a row larger than one object reads back after its cuts', async () => {
    await runHistory(101, true);
  });
});
