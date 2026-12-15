import { randomUUID } from 'node:crypto';
import {
  captureEffect,
  type EffectValue,
  MAX_EFFECT_DELTA_CHARS,
} from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from './append.ts';
import { captureAgentWrite } from './capture.ts';

const SPAN_CHARS = 490 * 1024;
const WRITES = 55;

describe('captureAgentWrite agent-effect budget', () => {
  let db: NodeBrainDb;
  let appender: UpdateAppender;
  const brain = randomUUID();
  const doc = parseDocId(randomUUID());
  const epoch = randomUUID();
  const origin = Object.freeze({ source: 'local', context: { origin: 'test-write' } });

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
  });

  afterEach(() => {
    appender.destroy();
    db.close();
  });

  test('effect rows stay byte-bounded and never tip a within-limit write over the state cap', async () => {
    const live = new Y.Doc();
    const pad = 'p'.repeat(SPAN_CHARS - 8);
    live.getText('source').insert(0, `# Doc\n${pad}`);

    const capture = {
      appender,
      doc: live,
      origin,
      epoch,
      attribution: {
        actor: 'agent-a',
        session: 'agent-a',
        workspace: brain,
        doc,
        timestamp: Date.now(),
        summary: undefined,
      },
      maxDocBytes: 512 * 1024,
    };

    for (let i = 0; i < WRITES; i++) {
      await captureAgentWrite(capture, (staged) => {
        captureEffect(staged.getText('source'), 'agent-a', origin, 'seed');
        const ytext = staged.getText('source');
        ytext.delete(7, SPAN_CHARS - 8);
        ytext.insert(7, `r${i}-`.padEnd(SPAN_CHARS - 8, 'x'));
      });
    }

    const effectsMap = live.getMap<EffectValue>('agent-effects');
    expect(effectsMap.size).toBeLessThanOrEqual(50);
    for (const value of effectsMap.values()) {
      const insertedChars = value.delta.reduce(
        (sum, op) => sum + (typeof op.insert === 'string' ? op.insert.length : 0),
        0,
      );
      expect(insertedChars).toBeLessThanOrEqual(MAX_EFFECT_DELTA_CHARS);
      expect(value.insertedChars).toBe(SPAN_CHARS - 8);
      expect(value.deletedChars).toBe(SPAN_CHARS - 8);
    }
    expect(live.getText('source').toString().length).toBeLessThanOrEqual(512 * 1024);
  });
});
