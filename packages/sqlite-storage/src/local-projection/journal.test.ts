import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { LocalProjectionJournal, PENDING_OBLIGATIONS_SQL } from './journal.ts';

let db: NodeBrainDb;
let appender: UpdateAppender;
let source: Y.Doc;
const brain = randomUUID();
const binding = randomUUID();
const generation = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  source = new Y.Doc();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, brain, generation, '/fixture'],
    );
    tx.query('INSERT INTO folders (folder_id, brain_id, name) VALUES (?, ?, ?)', [
      'folder',
      brain,
      'folder',
    ]);
    tx.query(
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch)
      VALUES (?, ?, 'folder', 'doc.md', ?)`,
      [doc, brain, epoch],
    );
  });
});

afterEach(() => {
  appender.destroy();
  source.destroy();
  db.close();
});

async function append(text: string): Promise<void> {
  const state = Y.encodeStateVector(source);
  source.getText('source').insert(source.getText('source').length, text);
  await appender.append(
    {
      epoch,
      bytes: Y.encodeStateAsUpdate(source, state),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc,
        timestamp: Date.now(),
        summary: 'Edit file',
      },
    },
    'fail-fast',
  );
}

test('creation and each accepted update record immutable revisions, not the latest head mirror', async () => {
  await append('# first\r\n');
  await append('second\n');
  const pending = await LocalProjectionJournal.pending(db, binding);
  expect(pending.map((entry) => entry.seq)).toEqual([0, 1, 2]);
  expect(pending.map((entry) => entry.relPath)).toEqual([
    'folder/doc.md',
    'folder/doc.md',
    'folder/doc.md',
  ]);
  const first = pending[1];
  if (!first) throw new Error('missing first revision');
  expect(new TextDecoder().decode(await LocalProjectionJournal.readBytes(db, first))).toBe(
    '# first\r\n',
  );
});

test('settlement status follows the exact latest content and path revision', async () => {
  const first = await LocalProjectionJournal.status(db, binding, doc);
  expect(first.state).toBe('pending');
  if (!first.revision) throw new Error('Missing revision');
  const firstRevision = first.revision;
  await db.transaction((tx) => LocalProjectionJournal.settle(tx, firstRevision, Date.now()));
  expect((await LocalProjectionJournal.status(db, binding, doc)).state).toBe('settled');
  await append('next');
  const content = await LocalProjectionJournal.status(db, binding, doc);
  expect(content).toMatchObject({ state: 'pending', revision: { seq: 1 } });
  if (!content.revision) throw new Error('Missing revision');
  const contentRevision = content.revision;
  await db.transaction((tx) => LocalProjectionJournal.settle(tx, contentRevision, Date.now()));
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  expect(await LocalProjectionJournal.status(db, binding, doc)).toMatchObject({
    state: 'pending',
    revision: { seq: 1, relPath: 'folder/renamed.md', pathRevision: 2 },
  });
});

test('a requeued settled revision publishes the same bytes again and a pending one cannot be requeued', async () => {
  await append('# kept\n');
  const latest = await LocalProjectionJournal.status(db, binding, doc);
  if (!latest.revision) throw new Error('Missing revision');
  const settled = latest.revision;
  await expect(
    db.transaction((tx) => LocalProjectionJournal.requeue(tx, settled.operationId)),
  ).rejects.toThrow('Only a settled projection can be requeued');
  await db.transaction((tx) => LocalProjectionJournal.settle(tx, settled, Date.now()));
  const requeued = await db.transaction((tx) =>
    LocalProjectionJournal.requeue(tx, settled.operationId),
  );
  expect(await LocalProjectionJournal.status(db, binding, doc)).toMatchObject({
    state: 'pending',
    revision: { operationId: requeued, seq: settled.seq, relPath: settled.relPath },
  });
  const [ticket] = await LocalProjectionJournal.pending(db, binding, {
    after: settled.operationId,
  });
  if (!ticket) throw new Error('Missing requeued revision');
  expect(new TextDecoder().decode(await LocalProjectionJournal.readBytes(db, ticket))).toBe(
    '# kept\n',
  );
  await append('more');
  expect((await LocalProjectionJournal.pending(db, binding)).map((entry) => entry.seq)).toEqual([
    0, 1, 2,
  ]);
});

test('projection failure aborts the actual canonical appender transaction', async () => {
  await db.query(`CREATE TRIGGER reject_projection BEFORE INSERT ON local_projection_obligations
    BEGIN SELECT RAISE(ABORT, 'projection unavailable'); END`);
  await expect(append('not accepted')).rejects.toThrow('projection unavailable');
  expect((await db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  expect((await LocalProjectionJournal.pending(db, binding)).map((entry) => entry.seq)).toEqual([
    0,
  ]);
});

test('rename, extension change, folder rename and delete record their accepted paths', async () => {
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', doc]);
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.mdx', doc]);
  await db.query('UPDATE folders SET name = ? WHERE folder_id = ?', ['moved', 'folder']);
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), doc]);
  const pending = await LocalProjectionJournal.pending(db, binding);
  expect(pending.map((entry) => entry.relPath)).toEqual([
    'folder/doc.md',
    'folder/renamed.md',
    'folder/renamed.mdx',
    'moved/renamed.mdx',
    'moved/renamed.mdx',
  ]);
  expect(pending.map((entry) => entry.pathRevision)).toEqual([1, 2, 3, 4, 5]);
  expect(pending.at(-1)?.deleted).toBe(true);
});

test('an old completion cannot settle a newer revision', async () => {
  await append('one');
  const older = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!older) throw new Error('missing older revision');
  await append('two');
  const newer = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!newer) throw new Error('missing newer revision');
  expect(await db.transaction((tx) => LocalProjectionJournal.settle(tx, older, Date.now()))).toBe(
    true,
  );
  expect(await LocalProjectionJournal.isSettled(db, newer)).toBe(false);
  expect(await LocalProjectionJournal.isSettled(db, older)).toBe(true);
});

test.each(['generation', 'binding_epoch'])(
  'a completion from an earlier %s is refused',
  async (field) => {
    const ticket = (await LocalProjectionJournal.pending(db, binding))[0];
    if (!ticket) throw new Error('missing ticket');
    await db.query(`UPDATE local_projection_bindings SET ${field} = ? WHERE binding_id = ?`, [
      field === 'generation' ? randomUUID() : 2,
      binding,
    ]);
    expect(
      await db.transaction((tx) => LocalProjectionJournal.settle(tx, ticket, Date.now())),
    ).toBe(false);
    expect(await LocalProjectionJournal.isSettled(db, ticket)).toBe(false);
  },
);

test('paused projection continues recording accepted work but cannot acknowledge publication', async () => {
  await db.query("UPDATE local_projection_bindings SET state = 'paused'");
  await append('retained');
  const ticket = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!ticket) throw new Error('missing ticket');
  expect(ticket.seq).toBe(1);
  expect(await db.transaction((tx) => LocalProjectionJournal.settle(tx, ticket, Date.now()))).toBe(
    false,
  );
});

test('brains without a local binding do not acquire projection work', async () => {
  const other = randomUUID();
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [other, 'Other']);
  await db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
    randomUUID(),
    other,
    'remote',
    randomUUID(),
  ]);
  expect(
    (await db.query('SELECT operation_id FROM local_projection_obligations')).rows,
  ).toHaveLength(1);
});

async function settleWithCustody(): Promise<void> {
  await append('published');
  const ticket = (await LocalProjectionJournal.pending(db, binding)).at(-1);
  if (!ticket) throw new Error('Missing revision');
  const workspace = `${binding}:${generation}:1`;
  await db.transaction((tx) => {
    tx.query('INSERT INTO replica (workspace_id, doc_id, seq, update_bytes) VALUES (?, ?, ?, ?)', [
      workspace,
      doc,
      ticket.operationId,
      Y.encodeStateAsUpdate(source),
    ]);
    tx.query(
      'INSERT INTO base_content (workspace_id, doc_id, seq, base_bytes) VALUES (?, ?, ?, ?)',
      [workspace, doc, ticket.operationId, new TextEncoder().encode('published')],
    );
    tx.query('INSERT INTO doc_mapping (workspace_id, doc_id, seq, rel_path) VALUES (?, ?, ?, ?)', [
      workspace,
      doc,
      ticket.operationId,
      ticket.relPath,
    ]);
    LocalProjectionJournal.settle(tx, ticket, Date.now());
  });
}

test('restart acknowledgements recover exact settled vectors and honor the page cursor', async () => {
  await settleWithCustody();
  expect(await db.transaction((tx) => LocalProjectionJournal.settledDiskAcks(tx, binding))).toEqual(
    [{ docId: doc, path: 'folder/doc.md', stateVector: Y.encodeStateVector(source) }],
  );
  expect(
    await db.transaction((tx) => LocalProjectionJournal.settledDiskAcks(tx, binding, doc, 1)),
  ).toEqual([]);
});

test.each([
  'UPDATE docs SET deleted_at = 1',
  "UPDATE docs SET name = 'renamed'",
  "UPDATE local_projection_bindings SET state = 'paused'",
  "UPDATE local_projection_bindings SET generation = 'replacement'",
  'UPDATE local_projection_bindings SET binding_epoch = 2',
  'UPDATE replica SET seq = seq - 1',
  'UPDATE base_content SET seq = seq - 1',
  "UPDATE doc_mapping SET rel_path = 'wrong.md'",
  'UPDATE local_projection_obligations SET settled_at = NULL',
  `INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text)
   SELECT workspace_id, doc_id, 'diverged', '', '', '' FROM replica`,
])('restart acknowledgement refuses invalid settlement: %s', async (mutation) => {
  await settleWithCustody();
  await db.query(mutation);
  expect(await db.transaction((tx) => LocalProjectionJournal.settledDiskAcks(tx, binding))).toEqual(
    [],
  );
});

test('restart acknowledgement cannot represent a newer unprojected edit', async () => {
  await settleWithCustody();
  await append('still pending');
  expect(await db.transaction((tx) => LocalProjectionJournal.settledDiskAcks(tx, binding))).toEqual(
    [],
  );
});

test('the pending read searches only unsettled, unsuperseded obligations, not the settled history', async () => {
  const plan = (
    await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${PENDING_OBLIGATIONS_SQL}`, [
      binding,
      0,
      1,
      1,
    ])
  ).rows.map((row) => row.detail);
  expect(plan).toEqual([
    'SEARCH b USING INDEX sqlite_autoindex_local_projection_bindings_1 (binding_id=?)',
    'SEARCH o USING INDEX local_projection_unsettled (binding_id=? AND operation_id>? AND operation_id<?)',
  ]);
});
