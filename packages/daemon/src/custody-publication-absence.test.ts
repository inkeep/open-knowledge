import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished, test } from 'vitest';
import { CustodyStore } from './custody-store.ts';
import type { PublicationRecord } from './publication.ts';
import { PUBLICATION_ABSENCE_OP_ID } from './publication-absence.ts';

const encoder = new TextEncoder();
const key = { workspaceId: 'absence-workspace', docId: 'note' };
const base = encoder.encode('Earlier agreed text');
const incoming = encoder.encode('Published text');
const replica = Uint8Array.of(9, 8, 7);

function fixture(stagedIdentity = '5:8') {
  const dir = mkdtempSync(join(tmpdir(), 'ok-custody-absence-'));
  const path = join(dir, 'custody.db');
  const stores = new Set<CustodyStore>();
  const open = () => {
    const store = CustodyStore.open(path);
    stores.add(store);
    return store;
  };
  const close = (store: CustodyStore) => {
    store.close();
    stores.delete(store);
  };
  onTestFinished(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = open();
  store.commit({
    key,
    seq: 1,
    replicaUpdate: Uint8Array.of(1),
    baseBytes: base,
    mapping: { relPath: 'note.md', contentHash: 'earlier' },
    observedFile: { fileIdentity: '5:7', size: base.byteLength, mtimeNs: '10', ctimeNs: '20' },
  });
  store.commitReplicaPhase({ key, seq: 3, replicaUpdate: replica, baseBytes: incoming });
  const publication: PublicationRecord = {
    version: 2,
    id: 'aaaaaaaa-0000-0000-0000-000000000001',
    seq: 2,
    relPath: 'note.md',
    phase: 'held',
    holdReason: 'destination-recreated',
    accountedBytes: base,
    incomingBytes: incoming,
    displacedBytes: base,
    localBytes: null,
    stagedIdentity,
    displacedIdentity: '5:7',
    publicationSucceeded: true,
    acknowledgedDestination: null,
    sourceRemoval: null,
  };
  store.writePublication(key, publication);
  return { store, open, close, path, publication };
}

test('publication absence reopens with its historical base and unchanged newer replica', () => {
  const f = fixture();
  expect(f.store.accountPublicationAbsence(key, f.publication.id)).toBe(true);
  f.close(f.store);
  const reopened = f.open();
  expect(reopened.readBase(key)).toEqual({ seq: 2, baseBytes: incoming });
  expect(reopened.readReplica(key)).toEqual({ seq: 3, updateBytes: replica });
  expect(reopened.readAcknowledgedFile(key)).toBeNull();
  expect(reopened.readMapping(key)).toMatchObject({
    relPath: 'note.md',
    fileIdentity: '5:8',
    inode: '8',
    size: incoming.byteLength,
  });
  expect(reopened.readPublicationAbsence(key)).toEqual({
    publicationId: f.publication.id,
    relPath: 'note.md',
  });
  expect(reopened.listPublicationAbsenceKeys(key.workspaceId)).toEqual([key]);
  expect(reopened.listPublicationAbsenceKeys('other-workspace')).toEqual([]);
  expect(reopened.readPendingOps(key)).toEqual([]);
});

test('ordinary pending settlement preserves a retired publication absence', () => {
  const f = fixture();
  expect(f.store.accountPublicationAbsence(key, f.publication.id)).toBe(true);
  expect(f.store.clearPublication(key, f.publication.id)).toBe(true);
  f.store.commitReplicaPhase({
    key,
    seq: 4,
    replicaUpdate: Uint8Array.of(4),
    baseBytes: incoming,
    pendingOps: [],
  });
  f.close(f.store);
  const reopened = f.open();
  expect(reopened.hasPublicationAbsence(key)).toBe(true);
  expect(reopened.readPublicationAbsence(key)).toEqual({
    publicationId: f.publication.id,
    relPath: 'note.md',
  });
  expect(reopened.readBase(key)).toEqual({ seq: 2, baseBytes: incoming });
  expect(reopened.readPendingOps(key)).toEqual([]);
});

test('ordinary pending insertion cannot overwrite a publication absence', () => {
  const f = fixture();
  expect(f.store.accountPublicationAbsence(key, f.publication.id)).toBe(true);
  expect(() =>
    f.store.commitReplicaPhase({
      key,
      seq: 4,
      replicaUpdate: Uint8Array.of(4),
      baseBytes: incoming,
      pendingOps: [{ opId: PUBLICATION_ABSENCE_OP_ID, payload: Uint8Array.of(0) }],
    }),
  ).toThrow();
  expect(f.store.readReplica(key)).toEqual({ seq: 3, updateBytes: replica });
  expect(f.store.readPublicationAbsence(key)).toEqual({
    publicationId: f.publication.id,
    relPath: 'note.md',
  });
});

test('absence completion requires the matching retired publication', () => {
  const f = fixture();
  expect(f.store.accountPublicationAbsence(key, f.publication.id)).toBe(true);
  expect(f.store.clearPublicationAbsence(key, f.publication.id)).toBe(false);
  expect(f.store.hasPublicationAbsence(key)).toBe(true);
  expect(f.store.clearPublication(key, f.publication.id)).toBe(true);
  expect(f.store.clearPublicationAbsence(key, 'another-publication')).toBe(false);
  expect(f.store.hasPublicationAbsence(key)).toBe(true);
  expect(f.store.clearPublicationAbsence(key, f.publication.id)).toBe(true);
  expect(f.store.hasPublicationAbsence(key)).toBe(false);
});

for (const invalid of [
  'another receipt',
  'not published',
  'retained content',
  'changed displacement',
  'source removal',
  'newer base',
  'another path',
  'missing replica',
] as const) {
  test(`publication absence cannot advance custody with ${invalid}`, () => {
    const f = fixture();
    let id = f.publication.id;
    if (invalid === 'another receipt') id = 'another-publication';
    else if (invalid === 'newer base')
      f.store.commitBase(key, 3, encoder.encode('A later agreement'));
    else if (invalid === 'another path') f.store.commitMapping(key, 3, { relPath: 'elsewhere.md' });
    else if (invalid === 'missing replica') {
      const db = new DatabaseSync(f.path);
      try {
        db.prepare('DELETE FROM replica WHERE workspace_id = ? AND doc_id = ?').run(
          key.workspaceId,
          key.docId,
        );
      } finally {
        db.close();
      }
    } else {
      const db = new DatabaseSync(f.path);
      try {
        db.prepare(
          "DELETE FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = 'ok:publication:v1'",
        ).run(key.workspaceId, key.docId);
      } finally {
        db.close();
      }
      f.store.writePublication(key, {
        ...f.publication,
        ...(invalid === 'not published' && { publicationSucceeded: false }),
        ...(invalid === 'retained content' && { localBytes: encoder.encode('Unaccepted save') }),
        ...(invalid === 'changed displacement' && {
          displacedBytes: encoder.encode('Unaccepted save'),
        }),
        ...(invalid === 'source removal' && {
          sourceRemoval: { relPath: 'source.md', expected: null, completed: false },
        }),
      });
    }
    const before = {
      base: f.store.readBase(key),
      replica: f.store.readReplica(key),
      mapping: f.store.readMapping(key),
      acknowledged: f.store.readAcknowledgedFile(key),
      publication: f.store.readPublication(key),
    };
    expect(f.store.accountPublicationAbsence(key, id)).toBe(false);
    expect({
      base: f.store.readBase(key),
      replica: f.store.readReplica(key),
      mapping: f.store.readMapping(key),
      acknowledged: f.store.readAcknowledgedFile(key),
      publication: f.store.readPublication(key),
    }).toEqual(before);
    expect(f.store.hasPublicationAbsence(key)).toBe(false);
  });
}

test('absence key listing keeps a corrupt document separate from a healthy one', () => {
  const f = fixture();
  expect(f.store.accountPublicationAbsence(key, f.publication.id)).toBe(true);
  const healthy = { ...key, docId: 'healthy' };
  const db = new DatabaseSync(f.path);
  try {
    db.prepare(
      'INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) SELECT workspace_id, ?, op_id, seq, payload FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
    ).run(healthy.docId, key.workspaceId, key.docId, PUBLICATION_ABSENCE_OP_ID);
    db.prepare(
      'UPDATE pending_op SET payload = ? WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
    ).run(encoder.encode('{"version":0}'), key.workspaceId, key.docId, PUBLICATION_ABSENCE_OP_ID);
  } finally {
    db.close();
  }
  expect(f.store.listPublicationAbsenceKeys(key.workspaceId)).toEqual([healthy, key]);
  expect(() => f.store.readPublicationAbsence(key)).toThrow(key.docId);
  expect(f.store.readPublicationAbsence(healthy)).toEqual({
    publicationId: f.publication.id,
    relPath: 'note.md',
  });
  expect(f.store.hasPublicationAbsence(key)).toBe(true);
});

test('absence accounting keeps a file ID above 2^53 exactly as the inode hint', () => {
  const identity = '5:9007199254740993';
  const f = fixture(identity);
  let accepted = false;
  expect(() => {
    accepted = f.store.accountPublicationAbsence(key, f.publication.id);
  }).not.toThrow();
  expect(accepted).toBe(true);
  expect(f.store.readMapping(key)).toMatchObject({
    fileIdentity: identity,
    inode: '9007199254740993',
  });
  expect(f.store.readBase(key)).toEqual({ seq: 2, baseBytes: incoming });
  expect(f.store.readReplica(key)).toEqual({ seq: 3, updateBytes: replica });
});
