import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocMutationAttribution,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DEFAULT_ARCHIVE_BACKOFF, DEFAULT_SEAL_THRESHOLDS } from './archive-settings.ts';
import { recordPassOutage } from './attempts.ts';
import { blockLog } from './log-state.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealFixture,
} from './seal.test-helper.ts';
import { readNextSealDue, sealDueQuery } from './seal-pass.ts';
import { applySealThresholds } from './seal-thresholds.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const KIB = 1024;
const MIB = 1024 * KIB;
const ATTRIBUTION: DocMutationAttribution = {
  actor: 'agent-seal',
  session: 'session-seal',
  summary: undefined,
};

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

async function edited(
  name: DocumentPath,
  edits: readonly (readonly [chars: number, at: number])[],
) {
  const doc = await createSealDoc(fixture, name);
  for (const [chars, at] of edits) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, 'x'.repeat(chars));
      },
      { at },
    );
  }
  return doc;
}

function nextDue(): Promise<number | null> {
  return fixture.db.transaction((tx) => readNextSealDue(tx));
}

function alarmPlan(): Promise<string[]> {
  return fixture.db.transaction((tx) => {
    const query = sealDueQuery();
    return tx
      .query<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.due}`, query.params)
      .rows.map((step) => step.detail);
  });
}

function stateAccess(plan: readonly string[]): string[] {
  return plan.filter((detail) => /^(SCAN|SEARCH) (doc_log_state|s)\b/.test(detail));
}

async function seedPendingDocs(count: number): Promise<void> {
  await fixture.db.transaction((tx) => {
    for (let index = 0; index < count; index++) {
      const docId = `pending-${index}`;
      tx.query(
        `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch, created_at)
         VALUES (?, ?, NULL, ?, 'epoch-1', ?)`,
        [docId, fixture.brainId, `${docId}.md`, T0 + index],
      );
      tx.query(
        `INSERT INTO doc_log_state (doc_id, epoch, head_seq, live_bytes, pending_bytes, pending_since, last_edit_at)
         VALUES (?, 'epoch-1', 1, 16, 16, ?, ?)`,
        [docId, T0 + index, T0 + index],
      );
    }
  });
}

test('the alarm due query seeks the seal due, block retry, park retry and seal failure indexes, never scanning the pending documents', async () => {
  await seedPendingDocs(500);
  const outage = { brainId: fixture.brainId, pass: 'seal' } as const;
  await fixture.db.transaction((tx) => {
    for (const docId of ['pending-0', 'pending-1']) {
      recordPassOutage(
        tx,
        { ...outage, docId: parseDocId(docId), epoch: 'epoch-1' },
        T0 + DAY,
        DEFAULT_ARCHIVE_BACKOFF,
      );
    }
  });

  const access = stateAccess(await alarmPlan());

  expect(access).toEqual([
    'SEARCH doc_log_state USING COVERING INDEX doc_log_state_seal_due_at_idx (seal_due_at>?)',
    'SEARCH doc_log_state USING INDEX doc_log_state_block_retry_at_idx (block_retry_at>?)',
    'SEARCH doc_log_state USING INDEX doc_log_state_park_retry_at_idx (park_retry_at>?)',
    'SEARCH s USING INDEX doc_log_state_seal_failed_at_idx (seal_failed_at>?)',
  ]);
  expect(await nextDue()).toBe(T0 + DAY + 30_000);
});

test('a small edit comes due after the longest wait, a medium one after the idle window, and a large one at once', async () => {
  const small = await edited(storedDocumentPath('small.md'), [[16, T0]]);
  expect(await nextDue()).toBe(T0 + DAY);

  await appendEdit(
    fixture,
    small,
    (source) => source.getText('source').insert(0, 'y'.repeat(64 * KIB)),
    { at: T0 + 5 * MINUTE },
  );
  expect(await nextDue()).toBe(T0 + 6 * MINUTE);

  await edited(storedDocumentPath('large.md'), [[MIB, T0 + 5 * MINUTE]]);
  expect(await nextDue()).toBe(T0 + 5 * MINUTE);
});

test('a scheduled retry holds the document past its ready time until the retry, and clearing the block or deleting the document takes it off the clock', async () => {
  const doc = await edited(storedDocumentPath('retrying.md'), [[MIB, T0]]);
  await edited(storedDocumentPath('other.md'), [[16, T0 + MINUTE]]);
  expect(await nextDue()).toBe(T0);

  await fixture.db.transaction((tx) =>
    recordPassOutage(
      tx,
      { brainId: fixture.brainId, pass: 'seal', docId: doc.docId, epoch: doc.epoch },
      T0 + MINUTE,
      DEFAULT_ARCHIVE_BACKOFF,
    ),
  );
  expect(await nextDue()).toBe(T0 + MINUTE + 30_000);

  await fixture.db.transaction((tx) => blockLog(tx, doc.docId, doc.epoch, 'gap'));
  expect(await nextDue()).toBe(T0 + MINUTE + DAY);

  expect(
    (
      await fixture.registry.delete({
        scope: 'doc',
        path: storedDocumentPath('other.md'),
        attribution: ATTRIBUTION,
      })
    ).ok,
  ).toBe(true);
  expect(await nextDue()).toBeNull();
});

test('changing the thresholds moves every pending document to its new due time', async () => {
  await edited(storedDocumentPath('first.md'), [[16, T0]]);
  await edited(storedDocumentPath('second.md'), [[16, T0 + MINUTE]]);
  expect(await nextDue()).toBe(T0 + DAY);

  const shorter = { ...DEFAULT_SEAL_THRESHOLDS, maxWaitMs: 2 * MINUTE };
  await fixture.db.transaction((tx) => applySealThresholds(tx, shorter));
  expect(await nextDue()).toBe(T0 + 2 * MINUTE);

  const stored = await fixture.db.transaction((tx) =>
    tx
      .query<{ seal_due_at: number }>('SELECT seal_due_at FROM doc_log_state ORDER BY seal_due_at')
      .rows.map((row) => Number(row.seal_due_at)),
  );
  expect(stored).toEqual([T0 + 2 * MINUTE, T0 + 3 * MINUTE]);
  await fixture.db.transaction((tx) => applySealThresholds(tx, DEFAULT_SEAL_THRESHOLDS));
  expect(await nextDue()).toBe(T0 + DAY);
});
