import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { historyWindow } from '../doclog/history-window.ts';
import { UpdateAppender } from './append.ts';
import { KeyframeWriter, keyframeDue } from './keyframe.ts';
import { insertKeyframe } from './payloads.ts';

const KIB = 1024;
const MIB = 1024 * KIB;

let db: NodeBrainDb;
let appender: UpdateAppender;
let source: Y.Doc;
const brain = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  source = new Y.Doc();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      doc,
      brain,
      'doc.md',
      epoch,
    ]);
  });
});

afterEach(() => {
  appender.destroy();
  source.destroy();
  db.close();
});

function randomText(bytes: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
  let text = '';
  for (let index = 0; index < bytes; index++) {
    text += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return text;
}

async function appendText(bytes: number): Promise<number> {
  const state = Y.encodeStateVector(source);
  source.getText('source').insert(source.getText('source').length, randomText(bytes));
  const update = Y.encodeStateAsUpdate(source, state);
  await appender.append(
    {
      epoch,
      bytes: update,
      metadata: {
        actor: 'person',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc,
        timestamp: 1,
        summary: undefined,
      },
    },
    'fail-fast',
  );
  return update.byteLength;
}

async function keyframes() {
  return (
    await db.query<{ upto_seq: number; log_bytes: number }>(
      'SELECT upto_seq, log_bytes FROM doc_keyframes WHERE doc_id = ? ORDER BY upto_seq',
      [doc],
    )
  ).rows;
}

async function logBytes(): Promise<number> {
  const row = (
    await db.query<{ log_bytes: number }>(
      'SELECT log_bytes FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
      [doc, epoch],
    )
  ).rows[0];
  return Number(row?.log_bytes);
}

describe('the history window', () => {
  test.each([
    { state: 0, tail: 1 * MIB },
    { state: 100 * KIB, tail: 1 * MIB },
    { state: 256 * KIB, tail: 1 * MIB },
    { state: 300 * KIB, tail: 2 * MIB },
    { state: 2 * MIB, tail: 8 * MIB },
    { state: 3 * MIB, tail: 16 * MIB },
  ])(
    'a state of $state bytes keeps a tail of $tail bytes in blocks of half that, and a block of rows',
    ({ state, tail }) => {
      expect(historyWindow(state)).toEqual({
        tailBytes: tail,
        blockBytes: tail / 2,
        tailRows: 10_000,
        blockRows: 10_000,
      });
    },
  );
});

describe('keyframeDue', () => {
  test('a tail that reaches the block size is due whatever its row count', () => {
    expect(keyframeDue({ rows: 2, bytes: 512 * KIB, keyframeBytes: 10 * KIB })).toBe(true);
    expect(keyframeDue({ rows: 2, bytes: 512 * KIB, keyframeBytes: null })).toBe(true);
  });

  test('a tail under the block size and the row cadence is not due', () => {
    expect(keyframeDue({ rows: 2, bytes: 512 * KIB - 1, keyframeBytes: 10 * KIB })).toBe(false);
  });

  test('the block size follows the newest keyframe size', () => {
    expect(keyframeDue({ rows: 2, bytes: 600 * KIB, keyframeBytes: 300 * KIB })).toBe(false);
    expect(keyframeDue({ rows: 2, bytes: 1 * MIB, keyframeBytes: 300 * KIB })).toBe(true);
  });
});

describe('the write path', () => {
  test('a lineage records the bytes of every row it appends', async () => {
    const first = await appendText(10 * KIB);
    const second = await appendText(20 * KIB);

    expect(await logBytes()).toBe(first + second);
  });

  test('a few large rows make a keyframe due once their bytes reach the block size, below the row cadence', async () => {
    const writer = new KeyframeWriter({ db });
    const first = await appendText(300 * KIB);

    expect(await writer.recordAppend({ docId: doc, epoch, count: 1, bytes: first })).toEqual({
      written: false,
      reason: 'not-due',
    });

    const second = await appendText(300 * KIB);
    expect(await writer.recordAppend({ docId: doc, epoch, count: 1, bytes: second })).toMatchObject(
      { written: true, uptoSeq: 2 },
    );
    expect(await keyframes()).toEqual([{ upto_seq: 2, log_bytes: first + second }]);
  });

  test('a keyframe records the row bytes through its position, not through the head', async () => {
    const first = await appendText(5 * KIB);
    await appendText(7 * KIB);

    await db.transaction((tx) =>
      insertKeyframe(tx, { docId: doc, epoch, uptoSeq: 1, bytes: Uint8Array.of(0) }),
    );

    expect(await keyframes()).toEqual([{ upto_seq: 1, log_bytes: first }]);
  });
});
