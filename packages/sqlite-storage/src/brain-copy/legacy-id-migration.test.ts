import { randomUUID } from 'node:crypto';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { commentThreadMarkKey } from '@inkeep/openknowledge-server/comments-api';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import type { BrainImportPayload } from '../brain-import/export.ts';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  type BrainImportBatch,
  type BrainImportRow,
  type BrainImportTable,
  decodeImportValue,
  encodeImportValue,
} from '../brain-import/format.ts';
import { rekeyLegacyImportIds } from './legacy-id-migration.ts';

const BRAIN_ID = randomUUID();

function payloadOf(
  entries: readonly { readonly table: BrainImportTable; readonly row: BrainImportRow }[],
): BrainImportPayload {
  const batches = entries.map(
    ({ table, row }): BrainImportBatch => ({
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      table,
      rows: [row],
    }),
  );
  return {
    manifest: {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      migrationTag: 'migration',
      migrationCount: 1,
      ownerLocalIds: [],
      counts: {},
      batches: batches.length,
    },
    batches,
  };
}

function markedUpdate(threadId: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    const body = new Y.XmlText();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [body]);
    doc.getXmlFragment('default').push([paragraph]);
    body.insert(0, 'The launch date is Friday.');
    body.format(4, 11, { [commentThreadMarkKey({ threadId })]: { threadId } });
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

test('an update whose recorded size does not match its bytes refuses the move, naming its document and sequence', () => {
  const docId = randomUUID();
  const bytes = markedUpdate(randomUUID());
  const payload = payloadOf([
    {
      table: 'doc_updates',
      row: {
        doc_id: docId,
        epoch: 'epoch-1',
        seq: 7,
        bytes0: encodeImportValue(bytes),
        total_bytes: bytes.byteLength + 1,
        chunk_count: 1,
        session: 'typing',
        brain_id: BRAIN_ID,
        actor_timestamp: 1,
        summary: null,
      },
    },
  ]);

  expect(() => rekeyLegacyImportIds(payload, BRAIN_ID)).toThrow(
    expect.objectContaining({
      code: 'archive-unreadable',
      message: expect.stringContaining(`Update 7 of document ${docId}`),
      details: { docId, seq: '7' },
    }),
  );
});

test('an id that is neither a UUID nor a prefixed id refuses the move, naming the table and column that hold it', () => {
  const payload = payloadOf([
    {
      table: 'folders',
      row: {
        folder_id: 'not-an-id',
        brain_id: BRAIN_ID,
        parent_folder_id: null,
        name: 'guides',
        deleted_at: null,
      },
    },
  ]);

  expect(() => rekeyLegacyImportIds(payload, BRAIN_ID)).toThrow(
    expect.objectContaining({
      code: 'unmappable-id',
      message: expect.stringContaining('folders.folder_id'),
      details: expect.objectContaining({ table: 'folders', column: 'folder_id', id: 'not-an-id' }),
    }),
  );
});

function updateRow(docId: string, epoch: string, bytes: Uint8Array): BrainImportRow {
  return {
    doc_id: docId,
    epoch,
    seq: 1,
    bytes0: encodeImportValue(bytes),
    total_bytes: bytes.byteLength,
    chunk_count: 1,
    session: 'typing',
    brain_id: BRAIN_ID,
    actor_timestamp: 1,
    summary: null,
  };
}

function staleTabFrame(otherDocId: string): Uint8Array {
  const stale = new Y.Doc();
  try {
    stale.clientID = 7_001;
    stale.getMap('lifecycle').set('epoch', 'epoch-of-the-old-page');
    stale.getMap('lifecycle').set('docId', otherDocId);
    stale.getText('source').insert(0, 'Text poured in by a stale tab.');
    return Y.encodeStateAsUpdate(stale);
  } finally {
    stale.destroy();
  }
}

function skillRow(name: string, baselineRef: string): BrainImportRow {
  return {
    brain_id: BRAIN_ID,
    skill_name: name,
    entry_json: JSON.stringify({ source: 'acme/skills', contentHash: 'c', baselineRef }),
    updated_at: 1,
  };
}

function rowsOf(payload: BrainImportPayload, table: BrainImportTable): BrainImportRow[] {
  return payload.batches.filter((batch) => batch.table === table).flatMap((batch) => batch.rows);
}

test('a skill baseline reference that names no capture moves as it is, beside a capture UUID that is re-keyed although its capture is gone', () => {
  const gone = randomUUID();
  const payload = payloadOf([
    { table: 'skill_imports', row: skillRow('pdf', 'a.unavailable') },
    { table: 'skill_imports', row: skillRow('slides', `a.${gone}`) },
  ]);

  const moved = rekeyLegacyImportIds(payload, BRAIN_ID).payload;

  expect(
    rowsOf(moved, 'skill_imports').map((row) => [
      row.skill_name,
      (JSON.parse(String(row.entry_json)) as { baselineRef: string }).baselineRef,
    ]),
  ).toEqual([
    ['pdf', 'a.unavailable'],
    ['slides', `a.${resourceIdFromUuid('historyCapture', gone)}`],
  ]);
});

test("a stored frame stamped with another document's lineage moves stamped with its own document and epoch", () => {
  const docId = randomUUID();
  const payload = payloadOf([
    { table: 'doc_updates', row: updateRow(docId, 'epoch-2', staleTabFrame(randomUUID())) },
  ]);

  const [row] = rowsOf(rekeyLegacyImportIds(payload, BRAIN_ID).payload, 'doc_updates');
  const replayed = new Y.Doc();
  try {
    const stored = decodeImportValue(row?.bytes0 ?? null);
    if (!(stored instanceof Uint8Array)) throw new Error('the moved update is not binary');
    Y.applyUpdate(replayed, stored);

    expect(replayed.getMap('lifecycle').toJSON()).toEqual({
      docId: resourceIdFromUuid('document', docId),
      epoch: 'epoch-2',
    });
    expect(replayed.getText('source').toString()).toBe('Text poured in by a stale tab.');
  } finally {
    replayed.destroy();
  }
});
