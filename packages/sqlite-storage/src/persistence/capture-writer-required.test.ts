import { randomUUID } from 'node:crypto';
import { parseDocId, type WriterActor } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from './append.ts';
import { createSocketCaptureHook, UnattributedSocketEditError } from './capture.ts';

const YJS_UPDATE = 2;
const ADA = 'local-11111111-1111-4111-8111-111111111111';
const DESKTOP: WriterActor = {
  principalId: ADA,
  clientId: null,
  connectionType: 'desktop',
  sessionId: null,
  sessionName: null,
};

const brain = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

let db: NodeBrainDb;
let appender: UpdateAppender;
let hook: ReturnType<typeof createSocketCaptureHook>;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      doc,
      brain,
      'notes.md',
      epoch,
    ]);
  });
  hook = createSocketCaptureHook({
    appender,
    registry: { lookupForLoad: () => ({ id: doc, epoch }) },
    brainId: brain,
    capacity: db.capacity,
  });
});

afterEach(() => {
  appender.destroy();
  db.close();
});

function edit(): { readonly document: Y.Doc; readonly payload: Uint8Array } {
  const document = new Y.Doc();
  const typed = new Y.Doc();
  typed.getText('source').insert(0, 'typed');
  return { document, payload: Y.encodeStateAsUpdate(typed) };
}

async function rows() {
  return (
    await db.query(
      `SELECT session, principal_id, actor_client_id, actor_connection_type,
         actor_session_id, actor_session_name FROM doc_updates WHERE doc_id = ?`,
      [doc],
    )
  ).rows;
}

test.each([
  ['no connection context', undefined],
  ['no principal', { tabSessionId: 'tab-1', writer: DESKTOP }],
  [
    'an empty principal',
    { principalId: '', tabSessionId: 'tab-1', writer: { ...DESKTOP, principalId: '' } },
  ],
  ['a principal that is not text', { principalId: 7, writer: DESKTOP }],
  ['a principal with no writer', { principalId: ADA, tabSessionId: 'tab-1' }],
  [
    'a writer for another principal',
    { principalId: ADA, tabSessionId: 'tab-1', writer: { ...DESKTOP, principalId: 'someone' } },
  ],
])('a socket edit with %s is refused and stores nothing', async (_, context) => {
  const { document, payload } = edit();

  await expect(
    hook({ type: YJS_UPDATE, payload, documentName: 'notes.md', context, document }),
  ).rejects.toBeInstanceOf(UnattributedSocketEditError);
  expect(await rows()).toEqual([]);
});

test('a socket edit with its authenticated writer stores that writer and the tab session', async () => {
  const { document, payload } = edit();

  await hook({
    type: YJS_UPDATE,
    payload,
    documentName: 'notes.md',
    context: { principalId: ADA, tabSessionId: 'tab-1', writer: DESKTOP },
    document,
  });
  await appender.flush();

  expect(await rows()).toEqual([
    {
      session: 'tab-1',
      principal_id: ADA,
      actor_client_id: null,
      actor_connection_type: 'desktop',
      actor_session_id: null,
      actor_session_name: null,
    },
  ]);
});

test('a read-only socket frame with no principal is skipped without an error', async () => {
  const { document, payload } = edit();

  await hook({
    type: YJS_UPDATE,
    payload,
    documentName: 'notes.md',
    context: undefined,
    document,
    readOnly: true,
  });
  expect(await rows()).toEqual([]);
});
