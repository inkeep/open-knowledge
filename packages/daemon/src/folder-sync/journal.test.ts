import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type FolderSyncOperation,
  type FolderSyncReceipt,
  folderSyncCanonicalJson,
  folderSyncManifestHash,
  folderSyncOperationHash,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CloudEtag } from '../asset-model.ts';
import { CustodyStore } from '../custody-store.ts';
import { countOutcomes, FolderSyncJournal } from './journal.ts';

const PARTS_ETAG =
  '"sha256-parts-8-c7a6a2963d0a7b08e43c16de8bb01be87ba36c107febe0c06bc69e14981c081f"' as CloudEtag;
const identity = {
  bindingId: '11111111-1111-4111-8111-111111111111',
  incarnationId: '22222222-2222-4222-8222-222222222222',
};

function deleteOperation(index: number): FolderSyncOperation {
  return {
    kind: 'document_delete',
    operationId: `op-${index}`,
    dependsOn: [],
    guards: [],
    path: `notes/${index}.md`,
    item: {
      resource: { kind: 'document', itemId: `0000000${index}-0000-4000-8000-000000000000` },
      expected: { kind: 'snapshot', version: `ofs1.v${index}` },
    },
  };
}

function modeOperation(index: number, executable: boolean): FolderSyncOperation {
  return {
    kind: 'document_mode',
    operationId: 'op-1',
    dependsOn: [],
    guards: [],
    path: `scripts/${index}.sh`,
    item: {
      resource: { kind: 'document', itemId: `0000000${index}-0000-4000-8000-000000000000` },
      expected: { kind: 'snapshot', version: `ofs1.v${index}` },
    },
    executable,
  };
}

function receipt(index: number): FolderSyncReceipt {
  return {
    item: { kind: 'document', itemId: `0000000${index}-0000-4000-8000-000000000000` },
    result: { state: 'tombstone', path: `notes/${index}.md`, version: `ofs1.t${index}` },
    produced: [],
    commitId: `commit-${index}`,
  };
}

function modeReceipt(index: number): FolderSyncReceipt {
  const item = { kind: 'document', itemId: `0000000${index}-0000-4000-8000-000000000000` } as const;
  return {
    item,
    result: { state: 'present', path: `scripts/${index}.sh`, version: `ofs1.v${index}` },
    produced: [{ resource: item, version: `ofs1.v${index}` }],
    commitId: `commit-${index}`,
  };
}

describe('the folder sync journal in custody', () => {
  let dir: string;
  const open: CustodyStore[] = [];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-sync-journal-')));
  });

  afterEach(() => {
    for (const custody of open.splice(0)) custody.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function journal(workspaceId = 'ws-1') {
    const custody = CustodyStore.open(join(dir, 'custody.db'));
    open.push(custody);
    return { custody, journal: custody.folderSyncJournalFor(workspaceId) };
  }

  test('keeps the client binding identity it generated before registering, per workspace, across a restart', () => {
    const first = journal();
    const clientBindingId = first.journal.ensureClientBindingId();
    expect(clientBindingId).toMatch(/^ok-daemon-[0-9a-f-]{36}$/);
    expect(first.journal.ensureClientBindingId()).toBe(clientBindingId);
    expect(first.journal.readBinding()).toEqual({
      clientBindingId,
      identity: null,
      replaces: null,
    });
    first.journal.writeIdentity(identity);
    first.custody.close();
    open.splice(0);

    const reopened = journal();
    expect(reopened.journal.readBinding()).toEqual({ clientBindingId, identity, replaces: null });
    expect(reopened.custody.folderSyncJournalFor('ws-2').readBinding()).toBeNull();
  });

  test('records unsent intent, sent-unknown, and authoritative outcomes per operation, durably', () => {
    const { custody, journal: store } = journal();
    const batch = store.createBatch({
      origin: 'approved',
      reviewId: 'review-1',
      reviewRevision: 3,
      safetyGeneration: 7,
      policyVersion: 1,
      identity,
      manifestHash: `sha256:${'a'.repeat(64)}`,
      operations: [1, 2, 3, 4].map((index) => ({
        operation: deleteOperation(index),
        operationHash: `sha256:${String(index).repeat(64)}`,
        sourcePath: null,
      })),
    });
    expect(batch.state).toBe('intent');
    expect(batch.operations.map((op) => op.remote)).toEqual([
      'unsent',
      'unsent',
      'unsent',
      'unsent',
    ]);
    store.markRegistered(batch.batchKey, '33333333-3333-4333-8333-333333333333', 1);
    store.markSent(batch.batchKey, 0);
    store.recordOutcome(batch.batchKey, 0, { state: 'applied', receipt: receipt(1) });
    store.markLocalPhase(batch.batchKey, 0, 'done');
    store.markSent(batch.batchKey, 1);
    store.recordOutcome(batch.batchKey, 1, { state: 'refused', reason: 'stale_version' });
    store.markSent(batch.batchKey, 2);
    expect(store.status().pendingOutcomeCount).toBe(1);
    custody.close();
    open.splice(0);

    const reopened = journal().journal;
    const read = reopened.readBatch(batch.batchKey);
    expect(read).toMatchObject({ state: 'open', batchId: '33333333-3333-4333-8333-333333333333' });
    expect(read?.operations.map((op) => [op.remote, op.localPhase])).toEqual([
      ['applied', 'done'],
      ['refused', 'not-required'],
      ['sent', 'pending'],
      ['unsent', 'pending'],
    ]);
    expect(read?.operations[0]?.receipt).toEqual(receipt(1));
    expect(countOutcomes(read?.operations ?? [])).toEqual({
      applied: 1,
      refused: 1,
      checking: 1,
      notAttempted: 1,
    });
    expect(reopened.status()).toMatchObject({
      pendingOutcomeCount: 1,
      latest: { applied: 1, refused: 1, checking: 1, notAttempted: 1 },
    });

    reopened.recordOutcome(batch.batchKey, 2, { state: 'refused', reason: 'batch_sealed' });
    reopened.recordOutcome(batch.batchKey, 3, { state: 'refused', reason: 'batch_sealed' });
    reopened.recordOutcome(batch.batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
    const sealed = reopened.readBatch(batch.batchKey)?.operations ?? [];
    expect(sealed.map((op) => op.remote)).toEqual(['applied', 'refused', 'refused', 'refused']);
    expect(countOutcomes(sealed)).toEqual({ applied: 1, refused: 2, checking: 0, notAttempted: 1 });
    reopened.markTerminal(batch.batchKey, `sha256:${'b'.repeat(64)}`);
    reopened.markAcknowledged(batch.batchKey);
    expect(reopened.unacknowledged()).toEqual([]);
    expect(reopened.status().pendingOutcomeCount).toBe(0);
  });

  function sentBatch(store: FolderSyncJournal, operations: readonly FolderSyncOperation[]) {
    const batch = store.createBatch({
      origin: 'automatic',
      reviewId: `auto-${randomUUID()}`,
      reviewRevision: 0,
      safetyGeneration: 0,
      policyVersion: 1,
      identity,
      manifestHash: `sha256:${'a'.repeat(64)}`,
      operations: operations.map((operation, index) => ({
        operation,
        operationHash: `sha256:${String(index).repeat(64)}`,
        sourcePath: null,
      })),
    });
    store.markRegistered(batch.batchKey, randomUUID(), 1);
    for (const position of operations.keys()) store.markSent(batch.batchKey, position);
    return batch.batchKey;
  }

  test('a late terminal reply cannot reopen a batch another recovery has acknowledged', () => {
    const first = journal().journal;
    const batchKey = sentBatch(first, [deleteOperation(1)]);
    first.recordOutcome(batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
    first.markTerminal(batchKey, 'summary');
    const second = journal().journal;
    expect(second.unacknowledged()).toMatchObject([{ batchKey, state: 'terminal' }]);

    first.markAcknowledged(batchKey);
    second.markTerminal(batchKey, 'summary');

    expect(second.unacknowledged()).toEqual([]);
    expect(first.readBatch(batchKey)?.state).toBe('acknowledged');
  });

  test('a refused executable-bit change puts back the outstanding record that stood before it, after a reopen and a repeated dispatch, though every batch numbers its operations alike, and a second report of the refusal changes nothing', () => {
    const doc = { workspaceId: 'ws-1', docId: 'doc-1' };
    const first = journal();
    const set = sentBatch(first.journal, [modeOperation(1, true)]);
    const clear = sentBatch(first.journal, [modeOperation(1, false)]);
    first.custody.recordModeAttempt(doc, true, { batchKey: set, operationId: 'op-1' });
    first.custody.recordModeAttempt(doc, false, { batchKey: clear, operationId: 'op-1' });
    first.custody.recordModeAttempt(doc, false, { batchKey: clear, operationId: 'op-1' });
    first.custody.close();
    open.splice(0);

    const { custody, journal: store } = journal();
    expect(custody.readOutstandingMode(doc)).toBe(false);
    store.recordOutcome(clear, 0, { state: 'refused', reason: 'stale_version' });
    expect(custody.readOutstandingMode(doc)).toBe(true);
    store.recordOutcome(clear, 0, { state: 'refused', reason: 'batch_sealed' });
    expect(custody.readOutstandingMode(doc)).toBe(true);
  });

  test('a refused executable-bit set puts back an earlier outstanding clear, not the absence of a record, after a reopen', () => {
    const doc = { workspaceId: 'ws-1', docId: 'doc-2' };
    const first = journal();
    const clear = sentBatch(first.journal, [modeOperation(2, false)]);
    const set = sentBatch(first.journal, [modeOperation(2, true)]);
    first.custody.recordModeAttempt(doc, false, { batchKey: clear, operationId: 'op-1' });
    first.custody.recordModeAttempt(doc, true, { batchKey: set, operationId: 'op-1' });
    first.custody.close();
    open.splice(0);

    const { custody, journal: store } = journal();
    expect(custody.readOutstandingMode(doc)).toBe(true);
    store.recordOutcome(set, 0, { state: 'refused', reason: 'stale_version' });
    expect(custody.readOutstandingMode(doc)).toBe(false);
  });

  test('a refused executable-bit change with no earlier outstanding record leaves none, while an applied change or the refusal of another operation leaves its record in place', () => {
    const refusedDoc = { workspaceId: 'ws-1', docId: 'doc-1' };
    const appliedDoc = { workspaceId: 'ws-1', docId: 'doc-3' };
    const { custody, journal: store } = journal();
    const refused = sentBatch(store, [modeOperation(1, true)]);
    const other = sentBatch(store, [
      deleteOperation(1),
      { ...modeOperation(3, true), operationId: 'op-2' },
    ]);
    custody.recordModeAttempt(refusedDoc, true, { batchKey: refused, operationId: 'op-1' });
    custody.recordModeAttempt(refusedDoc, true, { batchKey: refused, operationId: 'op-1' });
    custody.recordModeAttempt(appliedDoc, true, { batchKey: other, operationId: 'op-2' });

    store.recordOutcome(other, 0, { state: 'refused', reason: 'stale_version' });
    store.recordOutcome(other, 1, { state: 'applied', receipt: modeReceipt(3) });
    expect(custody.readOutstandingMode(refusedDoc)).toBe(true);
    expect(custody.readOutstandingMode(appliedDoc)).toBe(true);

    store.recordOutcome(refused, 0, { state: 'refused', reason: 'batch_sealed' });
    expect(custody.readOutstandingMode(refusedDoc)).toBeUndefined();
    expect(custody.readOutstandingMode(appliedDoc)).toBe(true);
  });

  test.each(['ABORT', 'ROLLBACK'])(
    'a refused executable-bit change whose custody settlement fails with %s keeps the operation sent and its outstanding record, on the same connection and across a reopen, and settles both together when reported again',
    (resolution) => {
      const doc = { workspaceId: 'ws-1', docId: 'doc-4' };
      const first = journal();
      const batchKey = sentBatch(first.journal, [modeOperation(4, true)]);
      first.custody.recordModeAttempt(doc, true, { batchKey, operationId: 'op-1' });
      const raw = new DatabaseSync(join(dir, 'custody.db'));
      try {
        raw.exec(`CREATE TRIGGER refuse_mode_settlement BEFORE DELETE ON pending_op
        WHEN OLD.op_id = 'ok:outstanding-mode:v1'
        BEGIN SELECT RAISE(${resolution}, 'injected custody failure'); END`);
        expect(() =>
          first.journal.recordOutcome(batchKey, 0, { state: 'refused', reason: 'stale_version' }),
        ).toThrow('injected custody failure');
        expect(first.journal.readBatch(batchKey)?.operations[0]?.remote).toBe('sent');
        expect(first.custody.readOutstandingMode(doc)).toBe(true);
        first.custody.close();
        open.splice(0);

        const reopened = journal();
        expect(reopened.journal.readBatch(batchKey)?.operations[0]?.remote).toBe('sent');
        expect(reopened.custody.readOutstandingMode(doc)).toBe(true);

        raw.exec('DROP TRIGGER refuse_mode_settlement');
        reopened.journal.recordOutcome(batchKey, 0, { state: 'refused', reason: 'stale_version' });
        expect(reopened.journal.readBatch(batchKey)?.operations[0]?.remote).toBe('refused');
        expect(reopened.custody.readOutstandingMode(doc)).toBeUndefined();
      } finally {
        raw.close();
      }
    },
  );

  test('records refusal reasons the daemon does not know and reads them back verbatim across a restart', () => {
    const { custody, journal: store } = journal();
    const batch = store.createBatch({
      origin: 'approved',
      reviewId: 'review-unknown-reason',
      reviewRevision: 0,
      safetyGeneration: 0,
      policyVersion: 1,
      identity,
      manifestHash: `sha256:${'a'.repeat(64)}`,
      operations: [
        {
          operation: deleteOperation(1),
          operationHash: `sha256:${'1'.repeat(64)}`,
          sourcePath: null,
        },
        {
          operation: deleteOperation(2),
          operationHash: `sha256:${'2'.repeat(64)}`,
          sourcePath: null,
        },
      ],
    });
    store.markRegistered(batch.batchKey, '33333333-3333-4333-8333-333333333333', 1);
    store.markSent(batch.batchKey, 0);
    store.markSent(batch.batchKey, 1);
    store.recordOutcome(batch.batchKey, 0, { state: 'refused', reason: 'quota_exhausted' });
    store.recordOutcome(batch.batchKey, 1, { state: 'refused', reason: '' });
    expect(store.readBatch(batch.batchKey)?.operations[0]).toMatchObject({
      remote: 'refused',
      refusalReason: 'quota_exhausted',
    });
    custody.close();
    open.splice(0);

    const reopened = journal().journal.readBatch(batch.batchKey);
    expect(reopened?.operations.map((op) => [op.remote, op.refusalReason, op.localPhase])).toEqual([
      ['refused', 'quota_exhausted', 'not-required'],
      ['refused', '', 'not-required'],
    ]);
    expect(countOutcomes(reopened?.operations ?? [])).toEqual({
      applied: 0,
      refused: 2,
      checking: 0,
      notAttempted: 0,
    });
  });

  test('finds the operation an upload carries bytes for', () => {
    const { journal: store } = journal();
    const batch = store.createBatch({
      origin: 'automatic',
      reviewId: 'auto-1',
      reviewRevision: 0,
      safetyGeneration: 1,
      policyVersion: 1,
      identity,
      manifestHash: `sha256:${'c'.repeat(64)}`,
      operations: [
        {
          operation: deleteOperation(1),
          operationHash: `sha256:${'1'.repeat(64)}`,
          sourcePath: null,
        },
      ],
    });
    store.attachUpload(batch.batchKey, 0, 'upload-1', 3);
    expect(store.findByUpload('upload-1')).toMatchObject({
      batch: { batchKey: batch.batchKey },
      operation: { position: 0, uploadId: 'upload-1', uploadParts: 3 },
    });
    expect(store.findByUpload('upload-2')).toBeNull();
  });
  test('keeps the etag an uploaded operation published so recovery can settle from it', () => {
    const { journal: store } = journal();
    const batch = store.createBatch({
      origin: 'automatic',
      reviewId: 'auto-1',
      reviewRevision: 0,
      safetyGeneration: 1,
      policyVersion: 1,
      identity,
      manifestHash: `sha256:${'c'.repeat(64)}`,
      operations: [
        {
          operation: deleteOperation(1),
          operationHash: `sha256:${'1'.repeat(64)}`,
          sourcePath: null,
        },
      ],
    });
    store.attachUpload(batch.batchKey, 0, 'upload-1', 2);
    store.attachUploadEtag(batch.batchKey, 0, PARTS_ETAG);
    expect(store.findByUpload('upload-1')).toMatchObject({
      operation: { uploadId: 'upload-1', uploadParts: 2, uploadEtag: PARTS_ETAG },
    });
  });
  test('bounds acknowledged batches per origin and keeps every unrecovered batch', () => {
    const { journal: store } = journal();
    const make = (origin: 'approved' | 'automatic') =>
      store.createBatch({
        origin,
        reviewId: 'retention',
        reviewRevision: 0,
        safetyGeneration: 0,
        policyVersion: 1,
        identity,
        manifestHash: `sha256:${'a'.repeat(64)}`,
        operations: [
          {
            operation: deleteOperation(1),
            operationHash: `sha256:${'b'.repeat(64)}`,
            sourcePath: null,
          },
        ],
      });
    expect(store.automaticCreation('held.md')).toBe('unknown');
    store.ensureClientBindingId();
    store.writeIdentity(identity);
    expect(store.automaticCreation('held.md')).toBe('not-applied');
    const intent = make('approved');
    const open = make('automatic');
    store.markRegistered(open.batchKey, 'remote', 1);
    store.markSent(open.batchKey, 0);
    const terminal = make('approved');
    store.markTerminal(terminal.batchKey, 'summary');
    for (const origin of ['approved', 'automatic'] as const) {
      for (let i = 0; i < 103; i++) {
        const batch = make(origin);
        store.recordOutcome(batch.batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
        store.markTerminal(batch.batchKey, 'summary');
        store.markAcknowledged(batch.batchKey);
      }
      expect(
        store
          .batches()
          .filter((batch) => batch.origin === origin && batch.state === 'acknowledged'),
      ).toHaveLength(100);
    }
    expect(store.automaticCreation('held.md')).toBe('unknown');
    expect(
      store
        .unacknowledged()
        .map((batch) => batch.batchKey)
        .sort(),
    ).toEqual([intent.batchKey, open.batchKey, terminal.batchKey].sort());
    expect(store.status().pendingOutcomeCount).toBe(1);
  });

  test('reports the page an applied automatic create made, and only for its path', () => {
    const { journal: store } = journal();
    store.ensureClientBindingId();
    store.writeIdentity(identity);
    const itemId = '33333333-3333-4333-8333-333333333333';
    const create = (path: string) =>
      store.createBatch({
        origin: 'automatic',
        reviewId: path,
        reviewRevision: 0,
        safetyGeneration: 0,
        policyVersion: 1,
        identity,
        manifestHash: `sha256:${'d'.repeat(64)}`,
        operations: [
          {
            operation: {
              kind: 'document_create',
              operationId: 'op-1',
              dependsOn: [],
              guards: [],
              path,
              destination: {
                resource: { kind: 'path', path, parent: { kind: 'root' } },
                predicate: 'absent',
                expected: { kind: 'snapshot', version: 'ofs1.destination' },
              },
              effects: { createsFolders: [] },
              content: { digest: `sha256:${'e'.repeat(64)}`, length: 7 },
            },
            operationHash: `sha256:${'f'.repeat(64)}`,
            sourcePath: null,
          },
        ],
      });
    const unsent = create('held.md');
    expect(store.automaticCreation('held.md')).toBe('not-applied');
    store.markRegistered(unsent.batchKey, 'remote', 1);
    store.markSent(unsent.batchKey, 0);
    expect(store.automaticCreation('held.md')).toBe('unknown');
    const item = { kind: 'document', itemId } as const;
    store.recordOutcome(unsent.batchKey, 0, {
      state: 'applied',
      receipt: {
        item,
        result: { state: 'present', path: 'held.md', version: 'ofs1.v1' },
        produced: [{ resource: item, version: 'ofs1.v1' }],
        commitId: 'commit-1',
      },
    });
    expect(store.automaticCreation('held.md')).toEqual({ itemId });
    expect(store.automaticCreation('other.md')).toBe('not-applied');
  });

  test('aggregates status without reading descriptors and rejects corrupt journal rows on recovery', () => {
    const { journal: store } = journal();
    const batch = store.createBatch({
      origin: 'approved',
      reviewId: 'validation',
      reviewRevision: 0,
      safetyGeneration: 0,
      policyVersion: 1,
      identity,
      manifestHash: `sha256:${'a'.repeat(64)}`,
      operations: [
        {
          operation: deleteOperation(1),
          operationHash: `sha256:${'b'.repeat(64)}`,
          sourcePath: null,
        },
      ],
    });
    const db = new DatabaseSync(join(dir, 'custody.db'));
    try {
      const reader = vi.spyOn(store, 'readBatch');
      expect(store.status().latest).toMatchObject({ notAttempted: 1, applied: 0 });
      expect(reader).not.toHaveBeenCalled();
      reader.mockRestore();
      const mutations = [
        ['kind', 'future-kind'],
        ['descriptor', '{}'],
        ['descriptor', JSON.stringify({ ...deleteOperation(1), operationId: 'different' })],
        ['receipt', '{}'],
      ];
      for (const [column, value] of mutations) {
        db.prepare(`UPDATE folder_sync_operation SET ${column} = ? WHERE batch_key = ?`).run(
          value,
          batch.batchKey,
        );
        expect(() => store.readBatch(batch.batchKey)).toThrow(/folder sync journal/);
        const valid =
          column === 'kind'
            ? 'document_delete'
            : column === 'descriptor'
              ? JSON.stringify(deleteOperation(1))
              : null;
        db.prepare(`UPDATE folder_sync_operation SET ${column} = ? WHERE batch_key = ?`).run(
          valid,
          batch.batchKey,
        );
        expect(store.readBatch(batch.batchKey)?.operations[0]?.operation).toEqual(
          deleteOperation(1),
        );
      }
    } finally {
      db.close();
    }
  });
  test('a batch is journaled in the hyphenated spellings earlier daemons read, reads back as published and keeps the hashes it registered', async () => {
    const itemId = '00000001-0000-4000-8000-000000000000';
    const spelled = <Kind extends string, After extends string, NewFolder extends string>(
      kind: Kind,
      after: After,
      newFolder: NewFolder,
    ) => ({
      kind,
      operationId: 'op-1',
      dependsOn: ['op-0'],
      guards: [],
      fromPath: 'notes/1.md',
      toPath: 'moved/1.md',
      item: {
        resource: { kind: 'document' as const, itemId },
        expected: { kind: after, operationId: 'op-0' },
      },
      destination: {
        resource: {
          kind: 'path' as const,
          path: 'moved/1.md',
          parent: { kind: newFolder, path: 'moved' },
        },
        predicate: 'absent' as const,
        expected: { kind: 'snapshot' as const, version: 'ofs1.a1' },
      },
      effects: { createsFolders: ['moved'] },
    });
    const earlier = spelled('document-rename', 'afterOperation', 'new-folder');
    const published = spelled('document_rename', 'after_operation', 'new_folder');
    const digest = (value: unknown) =>
      `sha256:${createHash('sha256').update(folderSyncCanonicalJson(value)).digest('hex')}`;
    const operationHash = digest(earlier);
    const manifestHash = digest({ protocol: 1, operations: [operationHash] });
    const { journal: store } = journal();
    const batch = store.createBatch({
      origin: 'approved',
      reviewId: 'released',
      reviewRevision: 0,
      safetyGeneration: 0,
      policyVersion: 1,
      identity,
      manifestHash,
      operations: [{ operation: published, operationHash, sourcePath: null }],
    });
    const db = new DatabaseSync(join(dir, 'custody.db'));
    try {
      const row = db
        .prepare('SELECT kind, descriptor FROM folder_sync_operation WHERE batch_key = ?')
        .get(batch.batchKey);
      expect(row?.kind).toBe('document-rename');
      expect(JSON.parse(String(row?.descriptor))).toEqual(earlier);
    } finally {
      db.close();
    }

    const read = store.readBatch(batch.batchKey);
    const [recovered] = read?.operations ?? [];
    expect(recovered).toMatchObject({ kind: 'document_rename', operation: published });
    if (recovered === undefined) throw new Error('the journal lost the operation');
    expect(await folderSyncOperationHash(recovered.operation)).toBe(recovered.operationHash);
    expect(await folderSyncManifestHash([recovered.operation])).toBe(read?.manifestHash);
  });

  test('retains acknowledged remote receipts while local conflict completion can still recover, then prunes them when done', () => {
    const { custody } = journal();
    const local = custody.heldConflictsFor('ws-1');
    const db = new DatabaseSync(join(dir, 'custody.db'));
    let tick = 0;
    const store = new FolderSyncJournal(
      db,
      'ws-1',
      local,
      () => undefined,
      () => tick++,
    );
    const make = (reviewId: string) => {
      const batch = store.createBatch({
        origin: 'approved',
        reviewId,
        reviewRevision: 0,
        safetyGeneration: 0,
        policyVersion: 1,
        identity,
        manifestHash: `sha256:${'a'.repeat(64)}`,
        operations: [
          {
            operation: deleteOperation(1),
            operationHash: `sha256:${'b'.repeat(64)}`,
            sourcePath: null,
          },
        ],
      });
      store.markSent(batch.batchKey, 0);
      store.recordOutcome(batch.batchKey, 0, { state: 'applied', receipt: receipt(1) });
      store.markLocalPhase(batch.batchKey, 0, 'not-required');
      store.markTerminal(batch.batchKey, 'summary');
      store.markAcknowledged(batch.batchKey);
      return batch;
    };
    try {
      const kept = [];
      for (const phase of ['pending', 'witnessed', 'landed', 'interrupted'] as const) {
        const reviewId = `recover-${phase}`;
        local.recordSteps(reviewId, [
          {
            kind: 'complete',
            conflictId: 'doc',
            completion: {
              docId: 'doc',
              relPath: 'notes/1.md',
              strategy: 'mine',
              local: { kind: 'absent' },
              cloud: { kind: 'version', itemId: 'document:1', version: 'ofs1.v1' },
              baselineDigest: null,
              operationIds: ['op-1'],
            },
          },
        ]);
        local.markPhase(reviewId, 'complete:doc', phase);
        kept.push(make(reviewId));
      }
      const done = make('done-before-retention');
      for (let i = 0; i < 103; i++) make(`later-${i}`);
      expect(store.readBatch(done.batchKey)).toBeNull();
      for (const batch of kept)
        expect(store.readBatch(batch.batchKey)?.operations[0]?.receipt).toEqual(receipt(1));
      expect(store.batches()).toHaveLength(104);
      for (const batch of kept) local.markPhase(batch.reviewId, 'complete:doc', 'done');
      make('after-local-completion');
      for (const batch of kept) expect(store.readBatch(batch.batchKey)).toBeNull();
      expect(store.batches()).toHaveLength(100);
    } finally {
      db.close();
    }
  });
});
