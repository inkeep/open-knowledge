import { randomUUID } from 'node:crypto';
import { SAVES_REFUSED_STORAGE_FULL_REASON } from '@inkeep/openknowledge-core/document-save-notices';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from './append.ts';
import { createSocketCaptureHook } from './capture.ts';
import { SOCKET_EDITOR_CONTEXT } from './socket-context.test-helper.ts';

const YJS_UPDATE = 2;

const brain = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

let db: NodeBrainDb;
let appender: UpdateAppender;
let events: string[];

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
  events = [];
  appender.onSegmentRefused((_doc, _epoch, cause) => events.push(`refused ${cause}`));
  appender.onWriteLanded(() => events.push('landed'));
  appender.onSegmentCleared(() => events.push('cleared'));
});

afterEach(() => {
  vi.restoreAllMocks();
  appender.destroy();
  db.close();
});

function fullDisk() {
  return vi
    .spyOn(db, 'transaction')
    .mockRejectedValue(
      Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
    );
}

function hook(admitCapture?: () => Promise<void>) {
  return createSocketCaptureHook({
    appender,
    registry: { lookupForLoad: () => ({ id: doc, epoch }) },
    brainId: brain,
    capacity: db.capacity,
    ...(admitCapture === undefined ? {} : { admitCapture }),
  });
}

function typed(text: string) {
  const edit = new Y.Doc();
  edit.getText('source').insert(0, text);
  return {
    type: YJS_UPDATE,
    payload: Y.encodeStateAsUpdate(edit),
    documentName: 'notes.md',
    context: SOCKET_EDITOR_CONTEXT,
    document: new Y.Doc(),
  };
}

async function holdForStorage(): Promise<void> {
  const fault = fullDisk();
  await appender
    .append(
      {
        epoch,
        bytes: typed('held').payload,
        metadata: {
          actor: 'agent-test',
          session: 'session',
          workspace: brain,
          doc,
          timestamp: Date.now(),
          summary: undefined,
        },
      },
      'retain',
    )
    .catch(() => undefined);
  fault.mockRestore();
  fullDisk();
}

test('a frame a full disk refuses closes with the storage-full reason, and the next landed frame says so', async () => {
  const capture = hook();
  const fault = fullDisk();

  await expect(capture(typed('refused'))).rejects.toMatchObject({
    reason: SAVES_REFUSED_STORAGE_FULL_REASON,
  });
  fault.mockRestore();
  await capture(typed('landed'));

  expect(events).toEqual(['refused capacity', 'landed']);
});

test('a frame for a page whose writes are held for storage closes with the storage-full reason', async () => {
  await holdForStorage();
  expect(appender.refusalCause(doc, epoch)).toBe('capacity');

  await expect(hook()(typed('typed'))).rejects.toMatchObject({
    reason: SAVES_REFUSED_STORAGE_FULL_REASON,
  });
  expect(events).toContain('refused capacity');
});

test('an admission refusal for a page whose writes are held for storage closes with the storage-full reason', async () => {
  await holdForStorage();
  const refusal = Object.assign(new Error('recovering'), { reason: 'recovery-required' });

  await expect(hook(() => Promise.reject(refusal))(typed('typed'))).rejects.toMatchObject({
    reason: SAVES_REFUSED_STORAGE_FULL_REASON,
  });
});

test('an admission refusal for a page that storage is not holding keeps its own reason', async () => {
  const refusal = Object.assign(new Error('recovering'), { reason: 'recovery-required' });

  await expect(hook(() => Promise.reject(refusal))(typed('typed'))).rejects.toBe(refusal);
});

test('an admission error other than recovery keeps its own reason while the page is held for storage', async () => {
  await holdForStorage();
  const refusal = Object.assign(new Error('busy'), { reason: 'busy' });

  await expect(hook(() => Promise.reject(refusal))(typed('typed'))).rejects.toBe(refusal);
});
