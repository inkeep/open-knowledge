import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { EMPTY_LOG_HEAD, readLogHead } from '../doclog/log-state.ts';
import { UpdateAppender } from './append.ts';
import { type AgentWriteCapture, captureAgentWrite } from './capture.ts';
import { readBinaryPayload } from './payloads.ts';

const LINES = [
  'seed paragraph',
  'M0-echo foxtrot',
  'M1-echo hotel alpha',
  'M2-charlie',
  'M3-golf hotel',
  'M4-foxtrot delta',
  'M5-alpha delta',
];

async function documentRow() {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brain = randomUUID();
  const id = parseDocId(randomUUID());
  const epoch = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      id,
      brain,
      'notes.md',
      epoch,
    ]);
  });
  return {
    db,
    epoch,
    attribution: {
      actor: 'agent',
      session: 'session',
      workspace: brain,
      doc: id,
      summary: undefined,
    },
  };
}

function documentTypedByTwoPeers(): { live: Y.Doc; peer: Y.Doc } {
  const live = new Y.Doc();
  const peer = new Y.Doc();
  const text = live.getText('source');
  LINES.forEach((line, i) => {
    if (i % 2 === 0) {
      text.insert(text.length, `${line}\n\n`);
      return;
    }
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
    const peerText = peer.getText('source');
    peerText.insert(peerText.length, `${line}\n\n`);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(live)));
  });
  const nearEnd = text.length - 3;
  text.insert(nearEnd, 'x');
  text.delete(nearEnd, 1);
  return { live, peer };
}

test('an edit addressed by index after a committed agent write lands at that index', async () => {
  const row = await documentRow();
  const appender = new UpdateAppender({ db: row.db, fence: { assertFenceTokenSync() {} } });
  const { live, peer } = documentTypedByTwoPeers();
  try {
    await captureAgentWrite(
      {
        appender,
        doc: live,
        origin: {},
        epoch: row.epoch,
        attribution: row.attribution,
        createStage: () => new Y.Doc(),
        authority: { assertCurrent() {} },
      },
      (draft) => {
        const draftText = draft.getText('source');
        const at = draftText.toString().indexOf('alpha');
        draftText.delete(at, 'alpha'.length);
        draftText.insert(at, 'echo');
      },
    );
    const text = live.getText('source');
    const committed = text.toString();
    expect(committed).toContain('M1-echo hotel echo\n');

    const lastNewline = committed.length - 1;
    text.delete(lastNewline, 1);
    text.insert(lastNewline, '\n\nM6-foxtrot alpha\n');

    expect(text.toString()).toBe(`${committed.slice(0, lastNewline)}\n\nM6-foxtrot alpha\n`);
  } finally {
    appender.destroy();
    live.destroy();
    peer.destroy();
    row.db.close();
  }
});

const REMOVED_EARLIER = 'removed earlier\n\n';

function pageWithEarlierDeletion(): Y.Doc {
  const live = new Y.Doc();
  const text = live.getText('source');
  text.insert(0, `keep one\n\n${REMOVED_EARLIER}keep two\n\nagent target\n`);
  text.delete(text.toString().indexOf(REMOVED_EARLIER), REMOVED_EARLIER.length);
  return live;
}

function deletedLength(update: Uint8Array): number {
  let total = 0;
  for (const ranges of Y.decodeUpdate(update).ds.clients.values())
    for (const range of ranges) total += range.len;
  return total;
}

async function stagedWriteHarness() {
  const row = await documentRow();
  const appender = new UpdateAppender({ db: row.db, fence: { assertFenceTokenSync() {} } });
  const live = pageWithEarlierDeletion();
  const capture: AgentWriteCapture = {
    appender,
    doc: live,
    origin: {},
    epoch: row.epoch,
    attribution: row.attribution,
    createStage: () => new Y.Doc(),
    authority: { assertCurrent() {} },
  };
  const head = () => row.db.transaction((tx) => readLogHead(tx, row.attribution.doc, row.epoch));
  const dispose = () => {
    appender.destroy();
    live.destroy();
    row.db.close();
  };
  return { row, live, capture, head, dispose };
}

test("a staged agent write stores its own deletions, not the page's earlier ones", async () => {
  const { row, live, capture, dispose } = await stagedWriteHarness();
  const beforeWrite = Y.encodeStateAsUpdate(live);
  try {
    const result = await captureAgentWrite(capture, (draft) => {
      const text = draft.getText('source');
      const at = text.toString().indexOf('target');
      text.delete(at, 'target'.length);
      text.insert(at, 'edit');
    });
    const seq = result?.lastSeq;
    if (seq === null || seq === undefined) throw new Error('the agent write appended no row');
    const stored = await row.db.transaction((tx) =>
      readBinaryPayload(tx, 'update', { docId: row.attribution.doc, epoch: row.epoch, seq }),
    );

    expect(deletedLength(stored)).toBe('target'.length);
    const replayed = new Y.Doc();
    Y.applyUpdate(replayed, beforeWrite);
    Y.applyUpdate(replayed, stored);
    expect(replayed.getText('source').toString()).toBe('keep one\n\nkeep two\n\nagent edit\n');
    expect(live.getText('source').toString()).toBe('keep one\n\nkeep two\n\nagent edit\n');
    replayed.destroy();
  } finally {
    dispose();
  }
});

test('a staged agent write that changes nothing stores nothing on a page with earlier deletions', async () => {
  const { live, capture, head, dispose } = await stagedWriteHarness();
  try {
    expect(await captureAgentWrite(capture, () => {})).toBeNull();
    expect(await head()).toBe(EMPTY_LOG_HEAD);

    await captureAgentWrite(capture, (draft) => {
      draft.getText('source').insert(0, 'x');
    });
    expect(await head()).not.toBe(EMPTY_LOG_HEAD);
    expect(live.getText('source').toString()).toBe('xkeep one\n\nkeep two\n\nagent target\n');
  } finally {
    dispose();
  }
});

test('a staged write edits a complete copy of the page', async () => {
  const { live, capture, dispose } = await stagedWriteHarness();
  const page = Y.encodeStateAsUpdate(live);
  const drafts: Uint8Array[] = [];
  try {
    await captureAgentWrite(capture, (draft) => {
      drafts.push(Y.encodeStateAsUpdate(draft));
      draft.getText('source').insert(0, 'x');
    });

    expect(drafts).toEqual([page]);
    expect(live.getText('source').toString()).toBe('xkeep one\n\nkeep two\n\nagent target\n');
  } finally {
    dispose();
  }
});
