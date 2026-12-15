import { Buffer } from 'node:buffer';
import { expect, onTestFinished, test } from 'vitest';
import {
  encodeArtifactTree,
  readArtifactCaptureById,
  recordArtifactVersion,
} from '../history/artifact-versions.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';
import { PAYLOAD_CHUNK_BYTES } from './storage-limits.ts';

test('a new brain stores a chunked skill baseline once and reads back its complete tree', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  const path = '.agents/skills/pdf';
  const record = {
    brainId: 'p',
    subjectKey: `skill-baseline:${path}`,
    path,
    createdBy: 'person-a',
    onBehalfOf: 'person-b',
    bytes: encodeArtifactTree([
      { path: 'SKILL.md', bytes: Buffer.from('# PDF') },
      { path: 'assets/large.bin', bytes: Buffer.alloc(PAYLOAD_CHUNK_BYTES + 9, 7) },
    ]),
  };
  const first = await db.transaction((tx) => recordArtifactVersion(tx, record));
  if ('refused' in first) throw new Error(first.refused);
  expect(first.recorded).toBe(true);
  expect(await db.transaction((tx) => recordArtifactVersion(tx, record))).toEqual({
    captureId: first.captureId,
    recorded: false,
  });
  const saved = await db.transaction((tx) =>
    readArtifactCaptureById(tx, { brainId: record.brainId, captureId: first.captureId }),
  );
  if (!saved) throw new Error('Missing stored skill baseline');
  expect(saved.metadata).toMatchObject({
    subjectKey: record.subjectKey,
    onBehalfOf: record.onBehalfOf,
  });
  expect(Buffer.from(saved.bytes).equals(record.bytes)).toBe(true);
  expect((await db.query('SELECT count(*) AS chunks FROM skill_baseline_chunks')).rows).toEqual([
    { chunks: 1 },
  ]);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});
