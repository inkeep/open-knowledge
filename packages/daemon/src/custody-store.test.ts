import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type AssetId,
  type PathFold,
  type RelPath,
  type Sha256Hex,
  sha256Bytes,
} from './asset-model.ts';
import type { DocKey, OrderedCommitStep, PendingOp, Settlement } from './custody-store.ts';
import {
  CustodyStore,
  MAX_CONFLICTS_PER_DOC,
  MAX_NOTICES_PER_WORKSPACE,
  MAX_TOMBSTONES_PER_WORKSPACE,
} from './custody-store.ts';
import type { FileId } from './file-id.ts';
import { PUBLICATION_OP_ID, type PublicationRecord } from './publication.ts';

const KEY: DocKey = { workspaceId: 'ws-1', docId: 'doc-1' };
const DB_NAME = 'custody.db';

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function settlement(overrides: {
  seq: number;
  key?: DocKey;
  replicaUpdate?: Uint8Array;
  baseBytes?: Uint8Array;
  pendingOps?: readonly PendingOp[];
  mapping?: Settlement['mapping'];
  observedFile?: Settlement['observedFile'];
}): Settlement {
  return {
    key: overrides.key ?? KEY,
    seq: overrides.seq,
    replicaUpdate: overrides.replicaUpdate ?? bytes(1),
    baseBytes: overrides.baseBytes ?? bytes(2),
    pendingOps: overrides.pendingOps,
    mapping: overrides.mapping,
    observedFile: overrides.observedFile,
  };
}

function fullSettlement(seq: number): Settlement {
  return settlement({
    seq,
    replicaUpdate: bytes(seq, seq),
    baseBytes: bytes(seq * 10),
    pendingOps: [{ opId: 'op-1', payload: bytes(1) }],
    mapping: { relPath: 'note.md', inode: '7', size: 3, mtimeMs: 100, contentHash: `h${seq}` },
  });
}

function snapshot(store: CustodyStore, key: DocKey) {
  const replica = store.readReplica(key);
  const base = store.readBase(key);
  return {
    replica: replica ? { seq: replica.seq, bytes: [...replica.updateBytes] } : null,
    base: base ? { seq: base.seq, bytes: [...base.baseBytes] } : null,
    pending: store.readPendingOps(key).map((op) => ({ opId: op.opId, payload: [...op.payload] })),
    mapping: store.readMapping(key),
  };
}

describe('CustodyStore', () => {
  let dir: string;
  let tracked: CustodyStore[];

  const dbPath = () => join(dir, DB_NAME);
  function track(name: string = DB_NAME): CustodyStore {
    const store = CustodyStore.open(join(dir, name));
    tracked.push(store);
    return store;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-'));
    tracked = [];
  });

  afterEach(() => {
    for (const store of tracked) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function publication(): PublicationRecord {
    return {
      version: 2,
      id: 'c0dad00d-0000-0000-0000-000000000001',
      seq: 2,
      relPath: 'renamed.md',
      accountedBytes: null,
      incomingBytes: bytes(2),
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      publicationSucceeded: false,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: {
        relPath: 'original.md',
        expected: { bytes: bytes(1), fileIdentity: '5:7', size: 1, mtimeNs: '10', ctimeNs: '20' },
        completed: false,
      },
      phase: 'prepared',
      holdReason: null,
    };
  }

  test('retains the original acknowledged publication destination across reopen and base advancement', () => {
    const store = track();
    store.commit(settlement({ seq: 1, baseBytes: bytes(2) }));
    const record = {
      ...publication(),
      stagedIdentity: '5:8',
      acknowledgedDestination: {
        baseSeq: 1,
        file: { bytes: bytes(2), fileIdentity: '5:8', size: 1, mtimeNs: '30', ctimeNs: '40' },
      },
    };
    store.writePublication(KEY, record);
    const reopened = track();
    expect(reopened.readPublication(KEY)).toEqual(record);
    reopened.commit(settlement({ seq: 3, baseBytes: bytes(3) }));
    expect(store.readPublication(KEY)).toEqual(record);
    expect(() =>
      store.writePublication(KEY, {
        ...record,
        acknowledgedDestination: {
          ...record.acknowledgedDestination,
          file: { ...record.acknowledgedDestination.file, ctimeNs: '50' },
        },
      }),
    ).toThrow('acknowledged destination');
    expect(reopened.readPublication(KEY)).toEqual(record);
  });

  test.each(['advanced base', 'unacknowledged bytes', 'different staged inode'] as const)(
    'refuses a new publication destination proof for %s',
    (invalid) => {
      const store = track();
      const seq = invalid === 'advanced base' ? 3 : 1;
      store.commit(
        settlement({ seq, baseBytes: invalid === 'unacknowledged bytes' ? bytes(3) : bytes(2) }),
      );
      const record = {
        ...publication(),
        stagedIdentity: invalid === 'different staged inode' ? '5:9' : '5:8',
        acknowledgedDestination: {
          baseSeq: seq,
          file: { bytes: bytes(2), fileIdentity: '5:8', size: 1, mtimeNs: '30', ctimeNs: '40' },
        },
      };
      expect(() => store.writePublication(KEY, record)).toThrow('acknowledged destination');
      expect(store.readPublication(KEY)).toBeNull();
    },
  );

  test('retains the immutable original source duty until its owned completion is durable', () => {
    const store = track();
    const record = publication();
    store.writePublication(KEY, record);
    expect(store.clearPublication(KEY, record.id)).toBe(false);
    store.commitReplicaPhase(settlement({ seq: 3, pendingOps: [] }));
    const reopened = track();
    expect(reopened.readPublication(KEY)).toEqual(record);
    if (record.sourceRemoval === null) throw new Error('Expected source removal');
    const completed = { ...record, sourceRemoval: { ...record.sourceRemoval, completed: true } };
    reopened.writePublication(KEY, completed);
    expect(() => store.writePublication(KEY, record)).toThrow('source removal ownership changed');
    expect(store.readPublication(KEY)).toEqual(completed);
    expect(store.clearPublication(KEY, record.id)).toBe(true);
    expect(reopened.readPublication(KEY)).toBeNull();
  });

  test.each(['path', 'bytes', 'identity', 'timestamp', 'forgotten'] as const)(
    'refuses a changed source removal %s within the same publication',
    (change) => {
      const store = track();
      const record = publication();
      store.writePublication(KEY, record);
      const removal = record.sourceRemoval;
      if (removal?.expected === null || removal?.expected === undefined)
        throw new Error('Expected source removal');
      const changed =
        change === 'forgotten'
          ? null
          : {
              ...removal,
              relPath: change === 'path' ? 'newer-mapping.md' : removal.relPath,
              expected: {
                ...removal.expected,
                bytes: change === 'bytes' ? bytes(9) : removal.expected.bytes,
                fileIdentity: change === 'identity' ? '5:8' : removal.expected.fileIdentity,
                ctimeNs: change === 'timestamp' ? '21' : removal.expected.ctimeNs,
              },
            };
      expect(() => store.writePublication(KEY, { ...record, sourceRemoval: changed })).toThrow(
        'source removal ownership changed',
      );
      expect(store.readPublication(KEY)).toEqual(record);
    },
  );

  test.each(['version', 'sourceRemoval', 'displacedIdentity'] as const)(
    'refuses incomplete publication ownership with missing or old %s',
    (field) => {
      const store = track();
      store.writePublication(KEY, publication());
      const raw = new DatabaseSync(dbPath());
      try {
        const row = raw
          .prepare('SELECT payload FROM pending_op WHERE op_id = ?')
          .get(PUBLICATION_OP_ID);
        if (!(row?.payload instanceof Uint8Array))
          throw new Error('Expected a publication payload');
        const payload = JSON.parse(Buffer.from(row.payload).toString('utf8'));
        if (field === 'version') payload.version = 1;
        else delete payload[field];
        raw
          .prepare('UPDATE pending_op SET payload = ? WHERE op_id = ?')
          .run(Buffer.from(JSON.stringify(payload)), PUBLICATION_OP_ID);
      } finally {
        raw.close();
      }
      expect(() => store.readPublication(KEY)).toThrow('Invalid publication custody');
    },
  );

  test.each(['old version', 'invalid JSON'] as const)(
    'attributes a corrupt publication beside a valid sibling: %s',
    (corruption) => {
      const store = track();
      const valid = publication();
      const corruptKey = { workspaceId: KEY.workspaceId, docId: 'doc-z-corrupt' };
      store.writePublication(KEY, valid);
      store.writePublication(corruptKey, valid);
      expect(store.listPublications(KEY.workspaceId)).toEqual([
        { key: KEY, record: valid },
        { key: corruptKey, record: valid },
      ]);
      const raw = new DatabaseSync(dbPath());
      try {
        raw
          .prepare(
            'UPDATE pending_op SET payload = ? WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
          )
          .run(
            Buffer.from(
              corruption === 'invalid JSON' ? '{' : JSON.stringify({ ...valid, version: 0 }),
            ),
            corruptKey.workspaceId,
            corruptKey.docId,
            PUBLICATION_OP_ID,
          );
      } finally {
        raw.close();
      }
      let decodedFailure: unknown;
      try {
        store.readPublication(corruptKey);
      } catch (error) {
        decodedFailure = error;
      }
      expect(decodedFailure).toBeInstanceOf(Error);
      if (!(decodedFailure instanceof Error)) throw new Error('Expected a decoder failure');
      let listedFailure: unknown;
      try {
        store.listPublications(KEY.workspaceId);
      } catch (error) {
        listedFailure = error;
      }
      expect(listedFailure).toBeInstanceOf(Error);
      if (!(listedFailure instanceof Error))
        throw new Error('Expected a publication listing failure');
      expect.soft(listedFailure.message).toContain(corruptKey.docId);
      expect.soft(listedFailure.cause).toMatchObject({
        name: decodedFailure.name,
        message: decodedFailure.message,
      });
      expect(store.readPublication(KEY)).toEqual(valid);
      expect(() => store.readPublication(corruptKey)).toThrow();
    },
  );

  test('lists the selected workspace publications without changing their records', () => {
    const store = track();
    const record = publication();
    const otherKey = { workspaceId: 'other-workspace', docId: KEY.docId };
    store.writePublication(KEY, record);
    store.writePublication(otherKey, { ...record, relPath: 'other.md' });
    expect(store.listPublications(KEY.workspaceId)).toEqual([{ key: KEY, record }]);
    expect(store.listPublications('missing-workspace')).toEqual([]);
    expect(store.readPublication(KEY)).toEqual(record);
    expect(store.readPublication(otherKey)).toEqual({ ...record, relPath: 'other.md' });
  });

  test('the custody database runs in WAL mode', () => {
    track();
    const raw = new DatabaseSync(dbPath());
    const mode = raw.prepare('PRAGMA journal_mode').get();
    raw.close();
    expect(mode).toEqual({ journal_mode: 'wal' });
  });

  test('base bytes round-trip as the exact bytes for use as a merge input', () => {
    const store = track();
    const base = new TextEncoder().encode('---\ntitle: x\n---\n\n# Hi\n');
    store.commit(settlement({ seq: 1, baseBytes: base }));

    const read = store.readBase(KEY);
    expect(read?.seq).toBe(1);
    expect(read?.baseBytes).toBeInstanceOf(Uint8Array);
    expect([...(read?.baseBytes ?? [])]).toEqual([...base]);
  });

  test('the acknowledged file is tied to the base and survives replica-only pending settlement', () => {
    const store = track();
    const observedFile = {
      fileIdentity: '5:7',
      size: 4,
      mtimeNs: '1000001',
      ctimeNs: '2000002',
    };
    store.commit({ ...settlement({ seq: 1 }), observedFile });
    expect(store.readAcknowledgedFile(KEY)).toEqual({ seq: 1, ...observedFile });
    expect(store.readPendingOps(KEY)).toEqual([]);
    store.commitReplicaPhase(settlement({ seq: 2, pendingOps: [] }));
    expect(store.readAcknowledgedFile(KEY)).toEqual({ seq: 1, ...observedFile });
    expect(store.readBase(KEY)?.seq).toBe(1);
    expect(store.commitBase(KEY, 2, bytes(3))).toBe(true);
    expect(store.readAcknowledgedFile(KEY)).toBeNull();
  });

  test('an executable bit sent without an answer stays recorded through a text settlement and a reopen, apart from the pending operations, until the agreed bit advances', () => {
    const store = track();
    store.commit(fullSettlement(1));
    store.recordModeAttempt(KEY, false, { batchKey: 'batch-1', operationId: 'op-1' });
    expect(store.readOutstandingMode(KEY)).toBe(false);
    store.recordModeAttempt(KEY, true, { batchKey: 'batch-2', operationId: 'op-1' });
    store.commit(fullSettlement(2));
    expect(store.readPendingOps(KEY)).toEqual([{ opId: 'op-1', payload: bytes(1) }]);

    const reopened = track();
    expect(reopened.readOutstandingMode(KEY)).toBe(true);
    expect(reopened.updateMappingExecutable(KEY, true)).toBe(true);
    expect(reopened.readOutstandingMode(KEY)).toBeUndefined();
    expect(reopened.readMapping(KEY)?.executable).toBe(true);
  });

  test('an unobserved base settlement cannot inherit an old file identity proof', () => {
    const store = track();
    const observedFile = {
      fileIdentity: '5:7',
      size: 4,
      mtimeNs: '1000001',
      ctimeNs: '2000002',
    };
    store.commitReplicaPhase(settlement({ seq: 1 }));
    expect(store.commitBase(KEY, 1, bytes(2), observedFile)).toBe(true);
    expect(store.readAcknowledgedFile(KEY)).toEqual({ seq: 1, ...observedFile });
    store.commit(settlement({ seq: 1, baseBytes: bytes(9) }));
    expect(store.readAcknowledgedFile(KEY)).toBeNull();
    store.commit({ ...settlement({ seq: 1 }), observedFile });
    expect(store.readAcknowledgedFile(KEY)).toEqual({ seq: 1, ...observedFile });
    store.commitReplicaPhase(settlement({ seq: 2 }));
    const raw = new DatabaseSync(dbPath());
    raw
      .prepare('UPDATE base_content SET seq = 2 WHERE workspace_id = ? AND doc_id = ?')
      .run(KEY.workspaceId, KEY.docId);
    raw.close();
    expect(store.readAcknowledgedFile(KEY)).toBeNull();
    store.commit(settlement({ seq: 3, baseBytes: bytes(9) }));
    expect(store.readAcknowledgedFile(KEY)).toBeNull();
  });

  test('a sampled pending observation becomes active only with its confirmed base across restart', () => {
    const oldObservation = {
      fileIdentity: '5:7',
      size: 4,
      mtimeNs: '1000001',
      ctimeNs: '2000002',
    };
    const pendingObservation = {
      fileIdentity: '5:7',
      size: 5,
      mtimeNs: '3000003',
      ctimeNs: '4000004',
    };
    const writer = track();
    writer.commit({ ...settlement({ seq: 1 }), observedFile: oldObservation });
    writer.commitReplicaPhase(
      settlement({
        seq: 2,
        observedFile: pendingObservation,
        mapping: {
          relPath: 'note.md',
          inode: '7',
          size: 5,
          mtimeMs: 3,
          contentHash: 'pending',
        },
      }),
    );
    expect(writer.readBase(KEY)?.seq).toBe(1);
    expect(writer.readAcknowledgedFile(KEY)).toBeNull();
    writer.close();
    tracked = [];

    const recovered = track();
    expect(recovered.readBase(KEY)?.seq).toBe(1);
    expect(recovered.readAcknowledgedFile(KEY)).toBeNull();
    expect(recovered.commitBase(KEY, 2, bytes(3))).toBe(true);
    expect(recovered.readAcknowledgedFile(KEY)).toEqual({ seq: 2, ...pendingObservation });
  });

  test('a sampled observation cannot activate for a different confirmed sequence', () => {
    const store = track();
    const observedFile = {
      fileIdentity: '5:7',
      size: 5,
      mtimeNs: '3000003',
      ctimeNs: '4000004',
    };
    store.commitReplicaPhase(settlement({ seq: 2, observedFile }));
    store.commitReplicaPhase(settlement({ seq: 3 }));
    expect(store.commitBase(KEY, 3, bytes(3))).toBe(true);
    expect(store.readAcknowledgedFile(KEY)).toBeNull();
  });

  test('one atomic commit persists replica, base, pending and mapping together', () => {
    const store = track();
    store.commit(
      settlement({
        seq: 1,
        replicaUpdate: bytes(9, 9, 9),
        baseBytes: bytes(1, 2, 3, 4),
        pendingOps: [
          { opId: 'op-1', payload: bytes(7) },
          { opId: 'op-2', payload: bytes(8) },
        ],
        mapping: { relPath: 'note.md', inode: '42', size: 4, mtimeMs: 1000, contentHash: 'abc123' },
      }),
    );

    expect([...(store.readReplica(KEY)?.updateBytes ?? [])]).toEqual([9, 9, 9]);
    expect([...(store.readBase(KEY)?.baseBytes ?? [])]).toEqual([1, 2, 3, 4]);
    expect(store.readPendingOps(KEY).map((op) => op.opId)).toEqual(['op-1', 'op-2']);
    expect(store.readMapping(KEY)).toEqual({
      relPath: 'note.md',
      inode: '42',
      size: 4,
      mtimeMs: 1000,
      contentHash: 'abc123',
    });
  });

  test('a text sibling becomes one asset and one page in an idempotent local transaction', () => {
    const store = track();
    const pageKey = { workspaceId: KEY.workspaceId, docId: 'page-id' };
    const siblingBytes = bytes(2);
    const siblingSha256 = sha256Bytes(siblingBytes);
    store.commit(
      settlement({
        seq: 4,
        baseBytes: siblingBytes,
        mapping: {
          relPath: 'README',
          inode: '7',
          size: siblingBytes.byteLength,
          mtimeMs: 9,
          contentHash: siblingSha256,
        },
      }),
    );
    const asset = {
      assetId: 'asset-id' as AssetId,
      relPath: 'README' as RelPath,
      sha256: siblingSha256,
      byteLength: siblingBytes.byteLength,
      hints: { ino: '7', size: siblingBytes.byteLength, mtimeMs: 9 },
    };
    const page = settlement({
      key: pageKey,
      seq: 1,
      replicaUpdate: bytes(8, 8),
      baseBytes: bytes(9, 9),
      pendingOps: [],
      mapping: { relPath: 'README.md', inode: '10', size: 2, mtimeMs: 11, contentHash: 'page' },
    });
    store.replaceTextDocumentWithAssetAndPage(KEY, 'README', asset, page);
    store.replaceTextDocumentWithAssetAndPage(KEY, 'README', asset, page);
    expect(snapshot(store, KEY)).toEqual({ replica: null, base: null, pending: [], mapping: null });
    expect(snapshot(store, pageKey)).toEqual({
      replica: { seq: 1, bytes: [8, 8] },
      base: { seq: 1, bytes: [9, 9] },
      pending: [],
      mapping: {
        relPath: 'README.md',
        inode: '10',
        size: 2,
        mtimeMs: 11,
        contentHash: 'page',
      },
    });
    expect(store.assets.settlements(KEY.workspaceId)).toMatchObject([
      {
        assetId: 'asset-id',
        relPath: 'README',
        sha256: siblingSha256,
        byteLength: siblingBytes.byteLength,
      },
    ]);
  });

  test('a text sibling transition refuses a different document that won the physical path', () => {
    const store = track();
    const winner = { workspaceId: KEY.workspaceId, docId: 'doc-winner' };
    const pageKey = { workspaceId: KEY.workspaceId, docId: 'page-id' };
    store.commit(
      settlement({
        key: winner,
        seq: 4,
        replicaUpdate: bytes(7, 7),
        baseBytes: bytes(8, 8),
        pendingOps: [{ opId: 'winner-op', payload: bytes(9, 9) }],
        mapping: { relPath: 'README', inode: '7', size: 8, mtimeMs: 9, contentHash: 'winner' },
      }),
    );

    expect(() =>
      store.replaceTextDocumentWithAssetAndPage(
        KEY,
        'README',
        {
          assetId: 'asset-id' as AssetId,
          relPath: 'README' as RelPath,
          sha256: 'a'.repeat(64) as Sha256Hex,
          byteLength: 8,
          hints: { ino: '7', size: 8, mtimeMs: 9 },
        },
        settlement({ key: pageKey, seq: 1, mapping: { relPath: 'README.md' } }),
      ),
    ).toThrow('Local custody changed before the text sibling transition settled');
    expect(snapshot(store, winner)).toEqual({
      replica: { seq: 4, bytes: [7, 7] },
      base: { seq: 4, bytes: [8, 8] },
      pending: [{ opId: 'winner-op', payload: [9, 9] }],
      mapping: {
        relPath: 'README',
        inode: '7',
        size: 8,
        mtimeMs: 9,
        contentHash: 'winner',
      },
    });
    expect(snapshot(store, pageKey).mapping).toBeNull();
    expect(store.assets.settlements(KEY.workspaceId)).toEqual([]);
  });

  test('a failed local text-sibling transition rolls back the document and asset changes together', () => {
    const store = track();
    const pageKey = { workspaceId: KEY.workspaceId, docId: 'page-id' };
    const siblingBytes = bytes(2);
    const siblingSha256 = sha256Bytes(siblingBytes);
    store.commit(
      settlement({
        seq: 4,
        baseBytes: siblingBytes,
        mapping: {
          relPath: 'README',
          inode: '7',
          size: siblingBytes.byteLength,
          mtimeMs: 9,
          contentHash: siblingSha256,
        },
      }),
    );
    const raw = new DatabaseSync(dbPath());
    raw.exec(`CREATE TRIGGER refuse_page_mapping BEFORE INSERT ON doc_mapping
      WHEN NEW.doc_id = 'page-id' BEGIN SELECT RAISE(ABORT, 'injected page mapping failure'); END`);
    raw.close();
    expect(() =>
      store.replaceTextDocumentWithAssetAndPage(
        KEY,
        'README',
        {
          assetId: 'asset-id' as AssetId,
          relPath: 'README' as RelPath,
          sha256: siblingSha256,
          byteLength: siblingBytes.byteLength,
          hints: { ino: '7', size: siblingBytes.byteLength, mtimeMs: 9 },
        },
        settlement({
          key: pageKey,
          seq: 1,
          mapping: { relPath: 'README.md' },
        }),
      ),
    ).toThrow('injected page mapping failure');
    expect(snapshot(store, KEY).mapping).toMatchObject({
      relPath: 'README',
      contentHash: siblingSha256,
    });
    expect(snapshot(store, pageKey)).toEqual({
      replica: null,
      base: null,
      pending: [],
      mapping: null,
    });
    expect(store.assets.settlements(KEY.workspaceId)).toEqual([]);
  });

  test('identity hints absent from a mapping are stored as null', () => {
    const store = track();
    store.commit(settlement({ seq: 1, mapping: { relPath: 'note.md' } }));
    expect(store.readMapping(KEY)).toEqual({
      relPath: 'note.md',
      inode: null,
      size: null,
      mtimeMs: null,
      contentHash: null,
    });
  });

  test('the ordered halt seam is reachable only behind the degraded flag', () => {
    const store = track();
    store.commit(settlement({ seq: 1 }), { haltAfterStep: 'replica' });
    expect(store.readReplica(KEY)?.seq).toBe(1);
    expect(store.readBase(KEY)?.seq).toBe(1);
  });

  test('the degraded flag takes the ordered path where a halt can interrupt it', () => {
    const store = track();
    store.commit(settlement({ seq: 1 }), { degraded: true, haltAfterStep: 'replica' });
    expect(store.readReplica(KEY)?.seq).toBe(1);
    expect(store.readBase(KEY)).toBeNull();
  });

  const STEPS: OrderedCommitStep[] = ['replica', 'pending', 'mapping', 'base'];
  for (const step of STEPS) {
    test(`ordered commit interrupted after the ${step} step never records a base ahead of its replica`, () => {
      const writer = track();
      writer.commit(fullSettlement(1), { degraded: true, haltAfterStep: step });

      const recovered = track();
      const state = recovered.checkCustody(KEY);
      expect(state.baseAhead).toBe(false);
      expect(recovered.readReplica(KEY)?.seq).toBe(1);
      if (step === 'base') {
        expect(recovered.readBase(KEY)?.seq).toBe(1);
      } else {
        expect(recovered.readBase(KEY)).toBeNull();
      }
    });
  }

  test('a full ordered commit advances base only after replica custody is durable', () => {
    const store = track();
    store.commit(fullSettlement(1), { degraded: true });
    const state = store.checkCustody(KEY);
    expect(state.baseAhead).toBe(false);
    expect(state.replicaSeq).toBe(1);
    expect(state.baseSeq).toBe(1);
  });

  test('checkCustody flags a base recorded ahead of its replica', () => {
    const first = CustodyStore.open(dbPath());
    first.commit(settlement({ seq: 1 }));
    expect(first.checkCustody(KEY).baseAhead).toBe(false);
    first.close();

    const raw = new DatabaseSync(dbPath());
    raw.exec('UPDATE base_content SET seq = 5');
    raw.close();

    const recovered = track();
    const state = recovered.checkCustody(KEY);
    expect(state.replicaSeq).toBe(1);
    expect(state.baseSeq).toBe(5);
    expect(state.baseAhead).toBe(true);
  });

  test('replaying an identical settlement twice yields the same store contents', () => {
    const store = track();
    const st = fullSettlement(3);
    store.commit(st);
    const once = snapshot(store, KEY);

    store.commit(st);
    expect(snapshot(store, KEY)).toEqual(once);
    expect(store.readPendingOps(KEY)).toHaveLength(1);
  });

  test('replaying an interrupted commit converges and is idempotent', () => {
    const writer = track();
    const st = fullSettlement(1);
    writer.commit(st, { degraded: true, haltAfterStep: 'replica' });

    const recovered = track();
    recovered.commit(st);
    const converged = snapshot(recovered, KEY);

    recovered.commit(st);
    expect(snapshot(recovered, KEY)).toEqual(converged);
    expect(recovered.checkCustody(KEY).baseAhead).toBe(false);
    expect(recovered.readBase(KEY)?.seq).toBe(1);
  });

  test('committed custody survives closing and reopening the database', () => {
    const writer = CustodyStore.open(dbPath());
    writer.commit(fullSettlement(2));
    writer.close();

    const reopened = track();
    expect(reopened.readReplica(KEY)?.seq).toBe(2);
    expect(reopened.readBase(KEY)?.seq).toBe(2);
    expect(reopened.readPendingOps(KEY).map((op) => op.opId)).toEqual(['op-1']);
    expect(reopened.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('a stale lower-seq settlement does not regress durable custody', () => {
    const store = track();
    store.commit(settlement({ seq: 2, replicaUpdate: bytes(2, 2), baseBytes: bytes(20) }));
    store.commit(settlement({ seq: 1, replicaUpdate: bytes(1), baseBytes: bytes(10) }));

    expect(store.readReplica(KEY)?.seq).toBe(2);
    expect([...(store.readReplica(KEY)?.updateBytes ?? [])]).toEqual([2, 2]);
    expect(store.readBase(KEY)?.seq).toBe(2);
    expect(store.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('a settlement without pendingOps leaves prior pending custody unchanged', () => {
    const store = track();
    store.commit(settlement({ seq: 1, pendingOps: [{ opId: 'op-a', payload: bytes(1) }] }));
    store.commit(settlement({ seq: 2 }));
    expect(store.readPendingOps(KEY).map((op) => op.opId)).toEqual(['op-a']);
  });

  test('a settlement with an empty pendingOps array clears pending custody', () => {
    const store = track();
    store.commit(settlement({ seq: 1, pendingOps: [{ opId: 'op-a', payload: bytes(1) }] }));
    store.commit(settlement({ seq: 2, pendingOps: [] }));
    expect(store.readPendingOps(KEY)).toHaveLength(0);
  });

  test('commitReplicaPhase persists replica, pending and mapping but withholds base', () => {
    const store = track();
    store.commitReplicaPhase(fullSettlement(1));
    expect(store.readReplica(KEY)?.seq).toBe(1);
    expect(store.readPendingOps(KEY).map((op) => op.opId)).toEqual(['op-1']);
    expect(store.readMapping(KEY)?.relPath).toBe('note.md');
    expect(store.readBase(KEY)).toBeNull();
    expect(store.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('commitBase advances base to a durable replica and reports success', () => {
    const store = track();
    store.commitReplicaPhase(fullSettlement(1));
    expect(store.commitBase(KEY, 1, bytes(10))).toBe(true);
    expect(store.readBase(KEY)?.seq).toBe(1);
    expect([...(store.readBase(KEY)?.baseBytes ?? [])]).toEqual([10]);
    expect(store.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('commitBase refuses to record a base ahead of its replica', () => {
    const store = track();
    store.commitReplicaPhase(fullSettlement(1));
    expect(store.commitBase(KEY, 2, bytes(20))).toBe(false);
    expect(store.readBase(KEY)).toBeNull();
    expect(store.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('commitBase without a durable replica records nothing', () => {
    const store = track();
    expect(store.commitBase(KEY, 1, bytes(1))).toBe(false);
    expect(store.readBase(KEY)).toBeNull();
  });

  test('commitBase does not regress a base already ahead of a stale advance', () => {
    const store = track();
    store.commitReplicaPhase(fullSettlement(2));
    expect(store.commitBase(KEY, 2, bytes(2))).toBe(true);
    expect(store.commitBase(KEY, 1, bytes(1))).toBe(false);
    expect(store.readBase(KEY)?.seq).toBe(2);
    expect([...(store.readBase(KEY)?.baseBytes ?? [])]).toEqual([2]);
  });

  test('a phased commit interrupted before base recovers with replica durable and no base ahead', () => {
    const writer = track();
    writer.commitReplicaPhase(fullSettlement(1));

    const recovered = track();
    expect(recovered.readReplica(KEY)?.seq).toBe(1);
    expect(recovered.readBase(KEY)).toBeNull();
    expect(recovered.checkCustody(KEY).baseAhead).toBe(false);

    recovered.commitReplicaPhase(fullSettlement(1));
    expect(recovered.commitBase(KEY, 1, bytes(10))).toBe(true);
    expect(recovered.readBase(KEY)?.seq).toBe(1);
    expect(recovered.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('replaying the replica and base phases yields the same store contents', () => {
    const store = track();
    const st = fullSettlement(1);
    store.commitReplicaPhase(st);
    store.commitBase(KEY, 1, st.baseBytes);
    const once = snapshot(store, KEY);

    store.commitReplicaPhase(st);
    store.commitBase(KEY, 1, st.baseBytes);
    expect(snapshot(store, KEY)).toEqual(once);
  });

  test('conflict records retain all three versions and accumulate in order', () => {
    const store = track();
    store.recordConflict(
      KEY,
      { reason: 'block-conflict', base: 'b0', ours: 'o0', theirs: 't0' },
      1,
    );
    store.recordConflict(KEY, {
      reason: 'dropped-local-line',
      base: 'b1',
      ours: 'o1',
      theirs: 't1',
    });
    expect(store.readConflicts(KEY)).toEqual([
      { reason: 'block-conflict', base: 'b0', ours: 'o0', theirs: 't0', createdSeq: 1 },
      { reason: 'dropped-local-line', base: 'b1', ours: 'o1', theirs: 't1', createdSeq: null },
    ]);
  });

  test('recording a conflict that is still the latest unresolved one keeps a single row', () => {
    const store = track();
    const conflict = { reason: 'delete-versus-canonical-edit', base: 'b', ours: '', theirs: 't' };
    store.recordConflict(KEY, conflict, 1);
    store.recordConflict(KEY, conflict, 2);
    expect(store.readConflicts(KEY)).toEqual([{ ...conflict, createdSeq: 1 }]);
    store.recordConflict(KEY, { ...conflict, theirs: 't2' }, 3);
    store.recordConflict(KEY, conflict, 4);
    expect(store.readConflicts(KEY).map((row) => row.createdSeq)).toEqual([1, 3, 4]);
    store.clearConflicts(KEY);
    store.recordConflict(KEY, conflict, 5);
    expect(store.readConflicts(KEY)).toEqual([{ ...conflict, createdSeq: 5 }]);
  });

  test('clearing conflicts by reason prefix deletes only the matching rows', () => {
    const store = track();
    for (const reason of ['refused:link', 'external-edit', 'refused:folder'])
      store.recordConflict(KEY, { reason, base: 'b', ours: reason, theirs: 't' });
    store.clearConflicts(KEY, 'refused:');
    expect(store.readConflicts(KEY, true).map((row) => row.reason)).toEqual(['external-edit']);
  });

  test('conflict records are scoped per doc', () => {
    const store = track();
    const other: DocKey = { workspaceId: 'ws-1', docId: 'doc-2' };
    store.recordConflict(KEY, { reason: 'block-conflict', base: 'b', ours: 'o', theirs: 't' });
    expect(store.readConflicts(other)).toEqual([]);
  });

  test('quarantine is a current status: recording twice replaces the reason', () => {
    const store = track();
    store.recordQuarantine(KEY, { reason: 'too-large' });
    store.recordQuarantine(KEY, { reason: 'conflict-markers' });
    expect(store.readQuarantine(KEY)).toEqual({ reason: 'conflict-markers' });
  });

  test('clearQuarantine lifts a doc back out of local-only', () => {
    const store = track();
    store.recordQuarantine(KEY, { reason: 'too-large' });
    store.clearQuarantine(KEY);
    expect(store.readQuarantine(KEY)).toBeNull();
  });

  test('conflict and quarantine records survive closing and reopening the database', () => {
    const writer = CustodyStore.open(dbPath());
    writer.recordConflict(KEY, {
      reason: 'suspect-emptying',
      base: 'big',
      ours: 'big',
      theirs: '',
    });
    writer.recordQuarantine(KEY, { reason: 'too-large' });
    writer.close();

    const reopened = track();
    expect(reopened.readConflicts(KEY)).toEqual([
      { reason: 'suspect-emptying', base: 'big', ours: 'big', theirs: '', createdSeq: null },
    ]);
    expect(reopened.readQuarantine(KEY)).toEqual({ reason: 'too-large' });
  });

  test('findMappingByPath resolves the bound doc by its current path', () => {
    const store = track();
    store.commit(fullSettlement(1));
    const found = store.findMappingByPath('ws-1', 'note.md');
    expect(found).toEqual({
      docId: 'doc-1',
      relPath: 'note.md',
      inode: '7',
      size: 3,
      mtimeMs: 100,
      contentHash: 'h1',
    });
    expect(store.findMappingByPath('ws-1', 'nothing-here.md')).toBeNull();
  });

  test('findMappingByPath finds an NFC-bound doc from the NFD spelling of its path', () => {
    const store = track();
    const nfc = 'notes/café.md'.normalize('NFC');
    const nfd = 'notes/café.md'.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    store.commitMapping(KEY, 1, { relPath: nfc, inode: '3' });

    expect(store.findMappingByPath('ws-1', nfd)).toEqual({
      docId: 'doc-1',
      relPath: nfc,
      inode: '3',
      size: null,
      mtimeMs: null,
      contentHash: null,
    });
    expect(store.findMappingByPath('ws-1', 'notes/cafe.md')).toBeNull();
  });

  test('the inode and content-hash lookups return every mapping in the workspace that carries them', () => {
    const store = track();
    store.commitMapping({ workspaceId: 'ws-1', docId: 'a' }, 1, {
      relPath: 'a.md',
      inode: '7',
      contentHash: 'shared',
    });
    store.commitMapping({ workspaceId: 'ws-1', docId: 'b' }, 2, {
      relPath: 'b.md',
      inode: '8',
      contentHash: 'shared',
    });
    store.commitMapping({ workspaceId: 'ws-2', docId: 'c' }, 3, {
      relPath: 'c.md',
      inode: '7',
      contentHash: 'shared',
    });

    expect(store.findMappingsByInode('ws-1', '7').map((m) => m.docId)).toEqual(['a']);
    expect(store.findMappingsByInode('ws-1', '9')).toEqual([]);
    expect(
      store
        .findMappingsByContentHash('ws-1', 'shared')
        .map((m) => m.docId)
        .sort(),
    ).toEqual(['a', 'b']);
    expect(store.findMappingsByContentHash('ws-1', 'other')).toEqual([]);
  });

  test('a fold-equal re-spelling keeps the recorded path, and a real rename replaces it', () => {
    const store = track();
    const nfc = 'notes/caf\u00e9.md';
    const nfd = 'notes/cafe\u0301.md';
    expect(nfd).not.toBe(nfc);
    store.commitMapping(KEY, 1, { relPath: nfc, inode: '3' });

    store.commitMapping(KEY, 2, { relPath: nfd, inode: '9' });

    expect(store.readMapping(KEY)).toMatchObject({ relPath: nfc, inode: '9' });
    expect(store.findMappingByPath('ws-1', nfd)?.relPath).toBe(nfc);

    store.commitMapping(KEY, 3, { relPath: 'notes/other.md', inode: '9' });

    expect(store.readMapping(KEY)?.relPath).toBe('notes/other.md');
  });

  test('carryFolderMappings moves only the renamed folder descendants in its own workspace', () => {
    const store = track();
    const bind = (workspaceId: string, docId: string, seq: number, relPath: string) =>
      store.commitMapping({ workspaceId, docId }, seq, {
        relPath,
        inode: `${BigInt(seq)}`,
        contentHash: `h${seq}`,
      });
    bind('ws-1', 'inside', 1, 'skills/foo/SKILL.md');
    bind('ws-1', 'nested', 2, 'skills/foo/refs/guide.md');
    bind('ws-1', 'sibling', 3, 'skills/foo2/SKILL.md');
    bind('ws-1', 'beside', 4, 'skills/foo.md');
    bind('ws-2', 'elsewhere', 5, 'skills/foo/SKILL.md');

    expect(store.carryFolderMappings('ws-1', 'skills/foo', 'skills/bar')).toBe(2);

    expect(store.readMapping({ workspaceId: 'ws-1', docId: 'inside' })).toMatchObject({
      relPath: 'skills/bar/SKILL.md',
      inode: '1',
      contentHash: 'h1',
    });
    expect(store.findMappingByPath('ws-1', 'skills/bar/refs/guide.md')?.docId).toBe('nested');
    expect(store.findMappingByPath('ws-1', 'skills/foo/SKILL.md')).toBeNull();
    expect(store.findMappingByPath('ws-1', 'skills/foo2/SKILL.md')?.docId).toBe('sibling');
    expect(store.findMappingByPath('ws-1', 'skills/foo.md')?.docId).toBe('beside');
    expect(store.findMappingByPath('ws-2', 'skills/foo/SKILL.md')?.docId).toBe('elsewhere');
  });

  test('carryFolderMappings carries a folder whose name holds a character outside the BMP', () => {
    const store = track();
    store.commitMapping({ workspaceId: 'ws-1', docId: 'plan' }, 1, {
      relPath: 'notes/\u{1F4C1} drafts/plan.md',
    });
    store.commitMapping({ workspaceId: 'ws-1', docId: 'sibling' }, 2, {
      relPath: 'notes/\u{1F4C1} drafts2/plan.md',
    });

    expect(
      store.carryFolderMappings('ws-1', 'notes/\u{1F4C1} drafts', 'notes/\u{1F4C2} done'),
    ).toBe(1);

    expect(store.findMappingByPath('ws-1', 'notes/\u{1F4C2} done/plan.md')?.docId).toBe('plan');
    expect(store.findMappingByPath('ws-1', 'notes/\u{1F4C1} drafts/plan.md')).toBeNull();
    expect(store.findMappingByPath('ws-1', 'notes/\u{1F4C1} drafts2/plan.md')?.docId).toBe(
      'sibling',
    );
  });

  test('commitMapping advances only the path, leaving replica and base untouched', () => {
    const store = track();
    store.commit(fullSettlement(1));
    const wrote = store.commitMapping(KEY, 2, {
      relPath: 'renamed.md',
      inode: '7',
      size: 5,
      mtimeMs: 200,
      contentHash: 'h1',
    });
    expect(wrote).toBe(true);
    expect(store.findMappingByPath('ws-1', 'renamed.md')?.docId).toBe('doc-1');
    expect(store.findMappingByPath('ws-1', 'note.md')).toBeNull();
    expect(store.readReplica(KEY)).toEqual({ seq: 1, updateBytes: bytes(1, 1) });
    expect(store.readBase(KEY)).toEqual({ seq: 1, baseBytes: bytes(10) });
  });

  test('a mapping gains a birth time only while it holds the inode it was read for and has none', () => {
    const store = track();
    store.commit(fullSettlement(1));
    store.commitMapping(KEY, 2, {
      relPath: 'note.md',
      inode: '7',
      size: 5,
      mtimeMs: 200,
      contentHash: 'h1',
    });
    const birth = (inode: FileId, fileBirth: string) => [{ docId: KEY.docId, inode, fileBirth }];
    expect(store.recordMappingBirths(KEY.workspaceId, birth('8', '100'))).toBe(0);
    expect(store.readMapping(KEY)?.fileBirth).toBeUndefined();
    expect(store.recordMappingBirths(KEY.workspaceId, birth('7', '100'))).toBe(1);
    expect(store.recordMappingBirths(KEY.workspaceId, birth('7', '200'))).toBe(0);
    expect(store.readMapping(KEY)).toMatchObject({
      inode: '7',
      fileBirth: '100',
      contentHash: 'h1',
    });
  });

  test('remote revision updates survive mapping refreshes and database reopen', () => {
    const writer = CustodyStore.open(dbPath());
    writer.commit(fullSettlement(1));
    expect(writer.updateRemoteRevision(KEY, '2026-09-23T04:00:00.000Z')).toBe(true);
    writer.commitMapping(KEY, 2, {
      relPath: 'note.md',
      inode: '8',
      size: 4,
      mtimeMs: 200,
      contentHash: 'h1',
    });
    writer.close();

    const reopened = track();
    expect(reopened.readMapping(KEY)).toMatchObject({
      relPath: 'note.md',
      remoteRevision: '2026-09-23T04:00:00.000Z',
    });
  });

  test('commitMapping drops a stale out-of-order advance below the current mapping seq', () => {
    const store = track();
    store.commit(fullSettlement(5));
    const wrote = store.commitMapping(KEY, 3, { relPath: 'older.md' });
    expect(wrote).toBe(false);
    expect(store.readMapping(KEY)?.relPath).toBe('note.md');
  });

  test('a combined rename-and-edit settlement advances mapping and replica atomically', () => {
    const store = track();
    store.commit(fullSettlement(1));
    store.commit(
      settlement({
        seq: 2,
        replicaUpdate: bytes(9, 9, 9),
        baseBytes: bytes(42),
        mapping: { relPath: 'moved.md', inode: '7', size: 8, mtimeMs: 300, contentHash: 'h2' },
      }),
    );
    expect(store.readReplica(KEY)).toEqual({ seq: 2, updateBytes: bytes(9, 9, 9) });
    expect(store.readBase(KEY)).toEqual({ seq: 2, baseBytes: bytes(42) });
    expect(store.findMappingByPath('ws-1', 'moved.md')?.docId).toBe('doc-1');
    expect(store.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('a tombstone round-trips by content hash and is consumed once', () => {
    const store = track();
    store.recordTombstone(KEY, { relPath: 'gone.md', contentHash: 'hZ' }, 4);
    const found = store.findTombstoneByHash('ws-1', 'hZ');
    expect(found).toMatchObject({
      docId: 'doc-1',
      relPath: 'gone.md',
      contentHash: 'hZ',
      createdSeq: 4,
    });
    expect(store.findTombstoneByHash('ws-1', 'no-match')).toBeNull();

    store.consumeTombstone(found?.id ?? -1);
    expect(store.findTombstoneByHash('ws-1', 'hZ')).toBeNull();
  });

  test('findTombstoneByHash returns the most recent match when several share a hash', () => {
    const store = track();
    store.recordTombstone(KEY, { relPath: 'first.md', contentHash: 'hDup' }, 1);
    store.recordTombstone(KEY, { relPath: 'second.md', contentHash: 'hDup' }, 2);
    expect(store.findTombstoneByHash('ws-1', 'hDup')?.relPath).toBe('second.md');
  });

  test("a page's latest unconsumed tombstone at a path ignores other pages and other paths that share its hash", () => {
    const store = track();
    const other: DocKey = { workspaceId: 'ws-1', docId: 'doc-2' };
    store.recordTombstone(KEY, { relPath: 'sub/notes.md', contentHash: 'hOld' }, 1);
    store.recordTombstone(KEY, { relPath: 'sub/notes.md', contentHash: 'hSame' }, 2);
    store.recordTombstone(KEY, { relPath: 'elsewhere.md', contentHash: 'hSame' }, 3);
    store.recordTombstone(other, { relPath: 'sub/notes.md', contentHash: 'hSame' }, 4);

    const latest = store.latestTombstoneAt(KEY, 'sub/notes.md');
    const otherPage = store.latestTombstoneAt(other, 'sub/notes.md');
    store.consumeTombstone(latest?.id ?? -1);

    expect({
      latest: {
        relPath: latest?.relPath,
        contentHash: latest?.contentHash,
        createdSeq: latest?.createdSeq,
      },
      otherPage: otherPage?.createdSeq,
      afterConsume: store.latestTombstoneAt(KEY, 'sub/notes.md')?.contentHash,
      missing: store.latestTombstoneAt(KEY, 'never.md'),
    }).toEqual({
      latest: { relPath: 'sub/notes.md', contentHash: 'hSame', createdSeq: 2 },
      otherPage: 4,
      afterConsume: 'hOld',
      missing: null,
    });
  });

  test('pruneTombstones bounds the grace window by settlement watermark', () => {
    const store = track();
    store.recordTombstone(KEY, { relPath: 'old.md', contentHash: 'hOld' }, 1);
    store.recordTombstone(KEY, { relPath: 'new.md', contentHash: 'hNew' }, 5);
    store.pruneTombstones('ws-1', 5);
    expect(store.findTombstoneByHash('ws-1', 'hOld')).toBeNull();
    expect(store.findTombstoneByHash('ws-1', 'hNew')?.relPath).toBe('new.md');
  });

  test('commitDeletion caps tombstones at the workspace retention limit, oldest first', () => {
    const store = track();
    const total = MAX_TOMBSTONES_PER_WORKSPACE + 5;
    for (let i = 0; i < total; i++) {
      const key: DocKey = { workspaceId: 'ws-1', docId: `doc-${i}` };
      store.commitDeletion(key, { relPath: `gone-${i}.md`, contentHash: `h${i}` }, 1);
    }
    for (let i = 0; i < 5; i++) {
      expect(store.findTombstoneByHash('ws-1', `h${i}`)).toBeNull();
    }
    expect(store.findTombstoneByHash('ws-1', 'h5')?.relPath).toBe('gone-5.md');
    expect(store.findTombstoneByHash('ws-1', `h${total - 1}`)?.relPath).toBe(
      `gone-${total - 1}.md`,
    );
  });

  test('conflict records cap per doc at the retention limit, keeping the most recent', () => {
    const store = track();
    const total = MAX_CONFLICTS_PER_DOC + 5;
    for (let i = 0; i < total; i++) {
      store.recordConflict(KEY, { reason: `r${i}`, base: 'b', ours: 'o', theirs: 't' }, i);
    }
    const rows = store.readConflicts(KEY);
    expect(rows).toHaveLength(MAX_CONFLICTS_PER_DOC);
    expect(rows[0]?.reason).toBe('r5');
    expect(rows.at(-1)?.reason).toBe(`r${total - 1}`);

    const sibling: DocKey = { workspaceId: 'ws-1', docId: 'doc-sibling' };
    store.recordConflict(sibling, { reason: 'solo', base: 'b', ours: 'o', theirs: 't' }, 1);
    expect(store.readConflicts(sibling)).toHaveLength(1);
  });

  test('notices cap per workspace at the retention limit, keeping the most recent', () => {
    const store = track();
    const total = MAX_NOTICES_PER_WORKSPACE + 3;
    for (let i = 0; i < total; i++) {
      store.recordNotice('ws-1', { actor: 'file-system', reason: `r${i}` });
    }
    const rows = store.readNotices('ws-1');
    expect(rows).toHaveLength(MAX_NOTICES_PER_WORKSPACE);
    expect(rows[0]?.reason).toBe('r3');
    expect(rows.at(-1)?.reason).toBe(`r${total - 1}`);
  });

  test('tombstones survive closing and reopening the database', () => {
    const writer = CustodyStore.open(dbPath());
    writer.recordTombstone(KEY, { relPath: 'gone.md', contentHash: 'hPersist' }, 9);
    writer.close();
    const reopened = track();
    expect(reopened.findTombstoneByHash('ws-1', 'hPersist')?.relPath).toBe('gone.md');
  });

  test('notices accumulate in insertion order and carry actor, doc and reason', () => {
    const store = track();
    store.recordNotice('ws-1', {
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
    });
    store.recordNotice('ws-1', {
      actor: 'file-system',
      doc: 'other',
      reason: 'delete-lost-race',
      detail: 'kept the remote edit',
      createdSeq: 7,
    });

    const notices = store.readNotices('ws-1');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
      detail: null,
      createdSeq: null,
    });
    expect(notices[1]).toMatchObject({
      doc: 'other',
      reason: 'delete-lost-race',
      detail: 'kept the remote edit',
      createdSeq: 7,
    });
    expect(notices[0].id).toBeLessThan(notices[1].id);
  });

  test('readNotices narrows to one doc label and scopes by workspace', () => {
    const store = track();
    store.recordNotice('ws-1', { actor: 'file-system', doc: 'a', reason: 'r1' });
    store.recordNotice('ws-1', { actor: 'file-system', doc: 'b', reason: 'r2' });
    store.recordNotice('ws-2', { actor: 'file-system', doc: 'a', reason: 'other-ws' });

    expect(store.readNotices('ws-1', { doc: 'a' }).map((n) => n.reason)).toEqual(['r1']);
    expect(store.readNotices('ws-1').map((n) => n.reason)).toEqual(['r1', 'r2']);
    expect(store.readNotices('ws-2', { doc: 'a' }).map((n) => n.reason)).toEqual(['other-ws']);
  });

  test('a notice with no doc reference stores null and is still readable', () => {
    const store = track();
    store.recordNotice('ws-1', { actor: 'ok-daemon', reason: 'workspace-level' });
    const [notice] = store.readNotices('ws-1');
    expect(notice.doc).toBeNull();
    expect(notice.reason).toBe('workspace-level');
  });

  test('notices survive closing and reopening the database', () => {
    const writer = CustodyStore.open(dbPath());
    writer.recordNotice('ws-1', { actor: 'file-system', doc: 'kept', reason: 'durable' });
    writer.close();
    const reopened = track();
    expect(reopened.readNotices('ws-1').map((n) => n.reason)).toEqual(['durable']);
  });

  test('commitDeletion clears the doc live rows so the freed path is no longer bound', () => {
    const store = track();
    store.commit(fullSettlement(1));
    expect(store.findMappingByPath('ws-1', 'note.md')?.docId).toBe('doc-1');

    store.commitDeletion(KEY, { relPath: 'note.md', contentHash: 'h1' }, 2);

    expect(store.readReplica(KEY)).toBeNull();
    expect(store.readBase(KEY)).toBeNull();
    expect(store.readPendingOps(KEY)).toEqual([]);
    expect(store.readMapping(KEY)).toBeNull();
    expect(store.findMappingByPath('ws-1', 'note.md')).toBeNull();
    expect(store.findTombstoneByHash('ws-1', 'h1')?.docId).toBe('doc-1');
    expect(store.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('document retirement clears its legacy echo rows while preserving a sibling row', () => {
    const store = track();
    store.commit(fullSettlement(1));
    const raw = new DatabaseSync(dbPath());
    try {
      const insert = raw.prepare(
        'INSERT OR REPLACE INTO echo_marker (workspace_id, doc_id, rel_path, content_hash, seq) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run(KEY.workspaceId, KEY.docId, 'legacy.md', 'legacy-hash', 1);
      insert.run(KEY.workspaceId, 'sibling', 'sibling.md', 'sibling-hash', 1);
      expect(
        raw.prepare('SELECT rel_path FROM echo_marker WHERE doc_id = ?').all(KEY.docId),
      ).toContainEqual({ rel_path: 'legacy.md' });
      store.commitDeletion(KEY, { relPath: 'note.md', contentHash: 'h1' }, 2);
      expect(
        raw.prepare('SELECT rel_path FROM echo_marker WHERE doc_id = ?').all(KEY.docId),
      ).toEqual([]);
      expect(
        raw
          .prepare('SELECT rel_path, content_hash FROM echo_marker WHERE doc_id = ?')
          .all('sibling'),
      ).toEqual([{ rel_path: 'sibling.md', content_hash: 'sibling-hash' }]);
    } finally {
      raw.close();
    }
  });

  test('a committed deletion is atomic and durable across reopen', () => {
    const writer = CustodyStore.open(dbPath());
    writer.commit(fullSettlement(1));
    writer.commitDeletion(KEY, { relPath: 'note.md', contentHash: 'h1' }, 2);
    writer.close();
    const reopened = track();
    expect(reopened.readMapping(KEY)).toBeNull();
    expect(reopened.readBase(KEY)).toBeNull();
    expect(reopened.findTombstoneByHash('ws-1', 'h1')?.relPath).toBe('note.md');
  });

  test('commitDeletion is scoped to its doc and leaves siblings untouched', () => {
    const store = track();
    const other: DocKey = { workspaceId: 'ws-1', docId: 'doc-2' };
    store.commit(fullSettlement(1));
    store.commit(
      settlement({ seq: 1, key: other, mapping: { relPath: 'other.md', contentHash: 'hO' } }),
    );

    store.commitDeletion(KEY, { relPath: 'note.md', contentHash: 'h1' }, 2);

    expect(store.readReplica(other)).not.toBeNull();
    expect(store.findMappingByPath('ws-1', 'other.md')?.docId).toBe('doc-2');
  });
});

describe('asset custody ownership, page links, drain marks and owed ends', () => {
  const WS = 'ws-1';
  const SHA_A = 'a'.repeat(64) as Sha256Hex;
  const SHOT = 'shots/shot.png' as RelPath;
  const SHOT_FOLD = SHOT as string as PathFold;
  const LATER = 'shots/later.png' as RelPath;
  const LATER_FOLD = LATER as string as PathFold;
  let dir: string;
  let store: CustodyStore;
  const dbPath = () => join(dir, DB_NAME);
  const reopen = () => {
    store.close();
    store = CustodyStore.open(dbPath());
  };
  const upload = (relPath: RelPath, owner?: string) => ({
    relPath,
    cloudName: relPath,
    intent: { kind: 'mint', supersedes: null } as const,
    idempotencyKey: `key-${relPath}`,
    sha256: SHA_A,
    hints: { ino: '7', size: 42, mtimeMs: 1000 },
    createdMs: 5,
    ...(owner === undefined ? {} : { owner }),
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-ownership-'));
    store = CustodyStore.open(dbPath());
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('an upload row keeps the principal that opened it across a reopen and a rekey, and reopening the path under another principal takes it over', () => {
    expect(store.assets.openUpload(WS, upload(SHOT, 'principal-a')).owner).toBe('principal-a');
    expect(store.assets.openUpload(WS, upload(LATER)).owner).toBeUndefined();
    reopen();

    expect(store.assets.uploadAt(WS, SHOT_FOLD)?.owner).toBe('principal-a');
    store.assets.rekeyUpload(WS, SHOT_FOLD, 'key-2');
    expect(store.assets.uploadAt(WS, SHOT_FOLD)).toMatchObject({
      idempotencyKey: 'key-2',
      owner: 'principal-a',
    });

    store.assets.openUpload(WS, upload(SHOT, 'principal-b'));
    reopen();
    expect(store.assets.uploads(WS).map((row) => [row.relPath, row.owner])).toEqual([
      [LATER, undefined],
      [SHOT, 'principal-b'],
    ]);
  });

  test('a link record keeps the page id it was handed across a reopen, a fix, a move and a later hand-off of the same page without an id', () => {
    const recorded = store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: SHOT,
      documentPath: 'notes/trip',
      createdMs: 10,
      pageId: 'page-1',
    });
    expect(recorded.pageId).toBe('page-1');
    store.assets.planLinkFix(WS, SHOT_FOLD, 'notes/trip', {
      to: 'shots/shot-1.png' as RelPath,
      trigger: 'suffix-walk',
    });
    reopen();

    expect(store.assets.pendingLinkFixes(WS)).toMatchObject([
      { documentPath: 'notes/trip', pageId: 'page-1', fix: { to: 'shots/shot-1.png' } },
    ]);
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: SHOT,
      documentPath: 'notes/trip',
      createdMs: 11,
    });
    expect(store.assets.linkAt(WS, SHOT_FOLD, 'notes/trip')?.pageId).toBe('page-1');

    store.assets.moveLink(WS, SHOT_FOLD, 'notes/trip', 'shots/shot-1.png' as RelPath, null);
    expect(store.assets.linkAt(WS, 'shots/shot-1.png' as PathFold, 'notes/trip')?.pageId).toBe(
      'page-1',
    );
    expect(
      store.assets.recordLink(WS, {
        sha256: SHA_A,
        relPath: LATER,
        documentPath: 'notes/other',
        createdMs: 12,
      }).pageId,
    ).toBeUndefined();
  });

  test('the not-linked time is stamped on the first not-linked answer only, survives a reopen and a move, and a new hand-off of the page clears it', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: SHOT,
      documentPath: 'notes/trip',
      createdMs: 10,
      pageId: 'page-1',
    });
    store.assets.planLinkFix(WS, SHOT_FOLD, 'notes/trip', {
      to: 'shots/shot-1.png' as RelPath,
      trigger: 'naming',
    });

    expect(store.assets.markNotLinked(WS, SHOT_FOLD, 'notes/trip', 1_000)).toBe(1_000);
    expect(store.assets.markNotLinked(WS, SHOT_FOLD, 'notes/trip', 5_000)).toBe(1_000);
    expect(store.assets.markNotLinked(WS, SHOT_FOLD, 'notes/unknown', 5_000)).toBeNull();
    reopen();

    expect(store.assets.pendingLinkFixes(WS)).toMatchObject([
      { documentPath: 'notes/trip', notLinkedSinceMs: 1_000 },
    ]);
    store.assets.moveLink(WS, SHOT_FOLD, 'notes/trip', LATER, {
      to: 'shots/shot-1.png' as RelPath,
      trigger: 'naming',
    });
    expect(store.assets.linkAt(WS, LATER_FOLD, 'notes/trip')?.notLinkedSinceMs).toBe(1_000);

    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: LATER,
      documentPath: 'notes/trip',
      createdMs: 20,
    });
    expect(store.assets.linkAt(WS, LATER_FOLD, 'notes/trip')?.notLinkedSinceMs).toBeUndefined();
  });

  test('moving a link onto a record of the same page keeps the earlier not-linked time and the page id either one had', () => {
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: SHOT,
      documentPath: 'notes/trip',
      createdMs: 1,
    });
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: LATER,
      documentPath: 'notes/trip',
      createdMs: 2,
      pageId: 'page-1',
    });
    store.assets.markNotLinked(WS, SHOT_FOLD, 'notes/trip', 3_000);
    store.assets.markNotLinked(WS, LATER_FOLD, 'notes/trip', 7_000);

    store.assets.moveLink(WS, SHOT_FOLD, 'notes/trip', LATER, null);

    expect(store.assets.linksOf(WS, LATER_FOLD)).toMatchObject([
      { relPath: LATER, documentPath: 'notes/trip', pageId: 'page-1', notLinkedSinceMs: 3_000 },
    ]);
  });

  test('a link record that follows its page to a new name keeps its path, fix, page id and not-linked time, and merges into a record already at that name', () => {
    const fix = { to: 'shots/shot-1.png' as RelPath, trigger: 'naming' as const };
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: SHOT,
      documentPath: 'notes/trip',
      createdMs: 1,
      pageId: 'page-1',
    });
    store.assets.planLinkFix(WS, SHOT_FOLD, 'notes/trip', fix);
    store.assets.markNotLinked(WS, SHOT_FOLD, 'notes/trip', 3_000);
    store.assets.recordLink(WS, {
      sha256: SHA_A,
      relPath: SHOT,
      documentPath: 'notes/journey',
      createdMs: 2,
    });

    store.assets.movePageLink(WS, SHOT_FOLD, 'notes/trip', 'notes/journey');
    store.assets.movePageLink(WS, SHOT_FOLD, 'notes/unknown', 'notes/elsewhere');
    reopen();

    expect(store.assets.linksOf(WS, SHOT_FOLD)).toMatchObject([
      {
        relPath: SHOT,
        documentPath: 'notes/journey',
        fix,
        pageId: 'page-1',
        notLinkedSinceMs: 3_000,
      },
    ]);
  });

  test('a drain mark keeps its first path, identity and time, is listed only for its workspace across a reopen, and clears by path', () => {
    const shot = { ino: '7', size: 42, mtimeMs: 1_700.5 };
    const later = { ino: '8', size: 43, mtimeMs: 1_800 };
    const first = { relPath: SHOT, relPathFold: SHOT_FOLD, hints: shot, markedMs: 10 };
    expect(store.assets.markDrain(WS, { relPath: SHOT, hints: shot, markedMs: 10 })).toEqual(first);
    expect(store.assets.markDrain(WS, { relPath: SHOT, hints: later, markedMs: 20 })).toEqual(
      first,
    );
    store.assets.markDrain(WS, { relPath: LATER, hints: later, markedMs: 15 });
    store.assets.markDrain('ws-2', { relPath: SHOT, hints: shot, markedMs: 30 });
    reopen();

    const second = { relPath: LATER, relPathFold: LATER_FOLD, hints: later, markedMs: 15 };
    expect(store.assets.drainMarks(WS)).toEqual([first, second]);
    expect(store.assets.drainMarkAt(WS, LATER_FOLD)).toEqual(second);
    store.assets.clearDrainMark(WS, SHOT_FOLD);
    expect(store.assets.drainMarkAt(WS, SHOT_FOLD)).toBeNull();
    expect(store.assets.drainMarks(WS)).toEqual([second]);
    expect(store.assets.drainMarks('ws-2')).toEqual([{ ...first, markedMs: 30 }]);
  });

  test('an owed end is listed only for its owner and workspace, escalates from abandon to discard but never back, and drops by upload id across a reopen', () => {
    const abandon = {
      uploadId: 'up-1',
      owner: 'principal-a',
      mode: 'abandon',
      recordedMs: 100,
    } as const;
    expect(store.assets.recordOwedEnd(WS, abandon)).toEqual(abandon);
    store.assets.recordOwedEnd(WS, {
      uploadId: 'up-2',
      owner: 'principal-b',
      mode: 'abandon',
      recordedMs: 101,
    });
    store.assets.recordOwedEnd('ws-2', { ...abandon, uploadId: 'up-3' });

    expect(
      store.assets.recordOwedEnd(WS, { ...abandon, mode: 'discard', recordedMs: 200 }),
    ).toEqual({ ...abandon, mode: 'discard' });
    expect(store.assets.recordOwedEnd(WS, { ...abandon, recordedMs: 300 })).toEqual({
      ...abandon,
      mode: 'discard',
    });
    reopen();

    expect(store.assets.owedEnds(WS, 'principal-a')).toEqual([{ ...abandon, mode: 'discard' }]);
    expect(store.assets.owedEnds(WS, 'principal-b')).toMatchObject([{ uploadId: 'up-2' }]);
    expect(store.assets.owedEnds(WS, 'principal-c')).toEqual([]);
    store.assets.dropOwedEnd(WS, 'up-1');
    expect(store.assets.owedEnds(WS, 'principal-a')).toEqual([]);
    expect(store.assets.owedEnds('ws-2', 'principal-a')).toMatchObject([{ uploadId: 'up-3' }]);
  });
});

describe('file IDs above 2^53', () => {
  const WS = 'ws-1';
  const ntfsFileId = (sequence: bigint, record: bigint): FileId =>
    `${BigInt.asIntN(64, (sequence << 48n) | record)}`;
  const ROUNDS_WITH_A = ntfsFileId(86n, 629_005n);
  const ROUNDS_WITH_B = ntfsFileId(86n, 629_004n);
  const ALL_64_BITS = ntfsFileId(65_535n, 629_004n);
  let dir: string;
  let stores: CustodyStore[];
  const open = () => {
    const store = CustodyStore.open(join(dir, DB_NAME));
    stores.push(store);
    return store;
  };
  const storedKinds = (sql: string) => {
    const db = new DatabaseSync(join(dir, DB_NAME));
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-file-ids-'));
    stores = [];
  });

  afterEach(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the fixture file IDs are distinct, above 2^53, and round to the same number', () => {
    expect(ROUNDS_WITH_A).not.toBe(ROUNDS_WITH_B);
    expect(BigInt(ROUNDS_WITH_A)).toBeGreaterThan(2n ** 53n);
    expect(Number(ROUNDS_WITH_A)).toBe(Number(ROUNDS_WITH_B));
    expect(BigInt(ALL_64_BITS)).toBeLessThan(0n);
  });

  test('a document keeps its exact file ID as an integer across a reopen and is found only by it', () => {
    const store = open();
    store.commitMapping({ workspaceId: WS, docId: 'a' }, 1, {
      relPath: 'a.md',
      inode: ROUNDS_WITH_A,
    });
    store.commitMapping({ workspaceId: WS, docId: 'b' }, 2, {
      relPath: 'b.md',
      inode: ROUNDS_WITH_B,
    });
    store.commitMapping({ workspaceId: WS, docId: 'c' }, 3, {
      relPath: 'c.md',
      inode: ALL_64_BITS,
    });
    expect(
      store.recordMappingBirths(WS, [
        { docId: 'a', inode: ROUNDS_WITH_B, fileBirth: '100' },
        { docId: 'b', inode: ROUNDS_WITH_B, fileBirth: '200' },
      ]),
    ).toBe(1);

    const reopened = open();
    expect(reopened.readMapping({ workspaceId: WS, docId: 'a' })).toMatchObject({
      inode: ROUNDS_WITH_A,
    });
    expect(reopened.readMapping({ workspaceId: WS, docId: 'a' })?.fileBirth).toBeUndefined();
    expect(reopened.readMapping({ workspaceId: WS, docId: 'b' })).toMatchObject({
      inode: ROUNDS_WITH_B,
      fileBirth: '200',
    });
    expect(reopened.allMappings(WS).map((mapping) => [mapping.docId, mapping.inode])).toEqual([
      ['a', ROUNDS_WITH_A],
      ['b', ROUNDS_WITH_B],
      ['c', ALL_64_BITS],
    ]);
    for (const [docId, inode] of [
      ['a', ROUNDS_WITH_A],
      ['b', ROUNDS_WITH_B],
      ['c', ALL_64_BITS],
    ] as const) {
      expect(reopened.findMappingsByInode(WS, inode).map((mapping) => mapping.docId)).toEqual([
        docId,
      ]);
    }
    expect(
      storedKinds('SELECT typeof(inode) AS kind FROM doc_mapping ORDER BY doc_id').map(
        (row) => row.kind,
      ),
    ).toEqual(['integer', 'integer', 'integer']);
  });

  test('a staging copy keeps its exact file ID as an integer across a reopen', () => {
    const store = open();
    store.recordStagingCopy(WS, { relPath: 'a.md.tmp', runId: 'run-1', recordedMs: 1 });
    store.recordStagingCopy(WS, { relPath: 'b.md.tmp', runId: 'run-1', recordedMs: 2 });
    store.identifyStagingCopy(WS, 'a.md.tmp', ROUNDS_WITH_A);
    store.identifyStagingCopy(WS, 'b.md.tmp', ALL_64_BITS);

    expect(
      open()
        .stagingCopies(WS)
        .map((copy) => [copy.relPath, copy.ino]),
    ).toEqual([
      ['a.md.tmp', ROUNDS_WITH_A],
      ['b.md.tmp', ALL_64_BITS],
    ]);
    expect(
      storedKinds('SELECT typeof(inode) AS kind FROM staging_copy').map((row) => row.kind),
    ).toEqual(['integer', 'integer']);
  });

  test('asset settlements, uploads, links, drain marks and holds keep exact file IDs across a reopen and match only their own', () => {
    const store = open();
    const SHA = 'a'.repeat(64) as Sha256Hex;
    const hintsA = { ino: ROUNDS_WITH_A, size: 42, mtimeMs: 1_000 };
    const hintsB = { ino: ROUNDS_WITH_B, size: 42, mtimeMs: 1_000 };
    const hintsAll = { ino: ALL_64_BITS, size: 42, mtimeMs: 1_000 };
    const a = 'a.png' as RelPath;
    const b = 'b.png' as RelPath;
    store.assets.settle(WS, {
      assetId: '00000000-0000-4000-8000-00000000000a' as AssetId,
      relPath: a,
      sha256: SHA,
      byteLength: 42,
      hints: hintsA,
    });
    store.assets.settle(WS, {
      assetId: '00000000-0000-4000-8000-00000000000b' as AssetId,
      relPath: b,
      sha256: SHA,
      byteLength: 42,
      hints: hintsB,
    });
    store.assets.openUpload(WS, {
      relPath: a,
      cloudName: a,
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'key-a',
      sha256: SHA,
      hints: hintsAll,
      createdMs: 5,
    });
    store.assets.recordLink(WS, {
      relPath: b,
      documentPath: 'notes',
      pageId: 'page-1',
      createdMs: 5,
      sha256: SHA,
      localHints: hintsAll,
    });
    store.assets.markDrain(WS, { relPath: a, hints: hintsB, markedMs: 6 });
    store.assets.openHold(WS, {
      subject: { kind: 'path', fold: b as string as PathFold },
      relPath: b,
      reason: 'empty-file',
      fingerprint: { kind: 'stat', hints: hintsA },
      firstSeenMs: 7,
    });

    const reopened = open();
    expect(reopened.assets.byInode(WS, ROUNDS_WITH_A).map((row) => row.relPath)).toEqual([a]);
    expect(reopened.assets.byInode(WS, ROUNDS_WITH_B).map((row) => row.relPath)).toEqual([b]);
    expect(reopened.assets.byInode(WS, ALL_64_BITS)).toEqual([]);
    expect(reopened.assets.settlements(WS).map((row) => row.hints)).toEqual([hintsA, hintsB]);
    expect(reopened.assets.uploads(WS).map((row) => row.hints)).toEqual([hintsAll]);
    expect(reopened.assets.linksAt(WS, b as string as PathFold)[0]?.localHints).toEqual(hintsAll);
    expect(reopened.assets.drainMarkAt(WS, a as string as PathFold)?.hints).toEqual(hintsB);
    expect(reopened.assets.holds(WS).map((row) => row.fingerprint)).toEqual([
      { kind: 'stat', hints: hintsA },
    ]);
    expect(
      storedKinds(
        `SELECT typeof(inode) AS kind FROM asset_custody
         UNION ALL SELECT typeof(inode) FROM asset_upload
         UNION ALL SELECT typeof(local_inode) FROM asset_link
         UNION ALL SELECT typeof(inode) FROM asset_drain_mark`,
      ).map((row) => row.kind),
    ).toEqual(['integer', 'integer', 'integer', 'integer', 'integer']);
  });
});
