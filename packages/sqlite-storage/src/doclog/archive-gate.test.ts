import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ARCHIVE_GATE_SQL } from './archive-gate.ts';
import {
  appendText,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const DAY = 24 * 60 * 60 * 1000;

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

async function gate(cutoff = 0) {
  const row = (
    await fixture.db.query<{ archive_mismatches: number; archive_unverified: number }>(
      ARCHIVE_GATE_SQL,
      [cutoff],
    )
  ).rows[0];
  return {
    mismatches: Number(row?.archive_mismatches),
    unverified: Number(row?.archive_unverified),
  };
}

async function archivedDoc(name: DocumentPath): Promise<SealDoc> {
  const doc = await createSealDoc(fixture, name);
  await appendText(fixture, doc, ['a', 'b', 'c']);
  await setState(doc, 'archived_through = 3, verified_through = 3, pending_since = NULL');
  return doc;
}

async function setState(doc: SealDoc, assignments: string): Promise<void> {
  await fixture.db.query(`UPDATE doc_log_state SET ${assignments} WHERE doc_id = ? AND epoch = ?`, [
    doc.docId,
    doc.epoch,
  ]);
}

test('a document whose archived rows are all verified holds the gate at zero', async () => {
  await archivedDoc(storedDocumentPath('verified.md'));

  expect(await gate()).toEqual({ mismatches: 0, unverified: 0 });
});

test('archived rows above both the verification watermark and the truncation point are unverified', async () => {
  const doc = await archivedDoc(storedDocumentPath('lagging.md'));

  await setState(doc, 'verified_through = 2');
  expect(await gate()).toEqual({ mismatches: 0, unverified: 1 });

  await setState(doc, 'truncated_through = 3');
  expect(await gate()).toEqual({ mismatches: 0, unverified: 0 });
});

test.each(['object-missing', 'object-mismatch'])(
  'a document parked for %s counts as a mismatch, not as unverified',
  async (cause) => {
    const doc = await archivedDoc(storedDocumentPath('parked.md'));
    await setState(doc, `prune_parked = '${cause}'`);

    expect(await gate()).toEqual({ mismatches: 1, unverified: 0 });
  },
);

test.each([
  ['parked after repeated errors', "prune_parked = 'repeated-errors'"],
  ['blocked by a gap', "block_cause = 'gap'"],
  ['blocked as too large', "block_cause = 'too-large', block_retry_at = 1"],
  ['with prune errors', 'prune_errors = 1'],
])('a document %s counts as unverified', async (_state, assignments) => {
  const doc = await archivedDoc(storedDocumentPath('held.md'));
  await setState(doc, assignments);

  expect(await gate()).toEqual({ mismatches: 0, unverified: 1 });
});

test('rows pending since before the cutoff count as unverified, and later ones do not', async () => {
  const doc = await archivedDoc(storedDocumentPath('pending.md'));
  await setState(doc, `pending_since = ${DAY}`);

  expect(await gate(DAY - 1)).toEqual({ mismatches: 0, unverified: 0 });
  expect(await gate(DAY)).toEqual({ mismatches: 0, unverified: 1 });
});

test('a deleted document is left out of the gate', async () => {
  const doc = await archivedDoc(storedDocumentPath('deleted.md'));
  await setState(doc, "verified_through = 0, prune_parked = 'object-missing'");
  await fixture.db.query('UPDATE docs SET deleted_at = 1 WHERE doc_id = ?', [doc.docId]);

  expect(await gate()).toEqual({ mismatches: 0, unverified: 0 });
});
