import { expect, onTestFinished, test } from 'vitest';
import {
  AGENT_UPLOAD_INDEXES,
  agentUploadIndexes,
  NO_AGENT_FIELDS,
  seedUploadBeforeAgentFields,
  UPLOAD_BEFORE_AGENT_FIELDS,
  uploadsWithAgentFields,
} from './agent-upload-fields-scenario.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('an upload with no agent fields has null defaults and both agent indexes', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await seedUploadBeforeAgentFields(db);
  expect(await uploadsWithAgentFields(db)).toEqual([
    { ...UPLOAD_BEFORE_AGENT_FIELDS, ...NO_AGENT_FIELDS },
  ]);
  expect(await agentUploadIndexes(db)).toEqual([...AGENT_UPLOAD_INDEXES]);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});
