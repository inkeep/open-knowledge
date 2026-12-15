import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import {
  CONTENT_MODIFIED_SCENARIO_START,
  runContentModifiedScenario,
} from './content-modified-scenario.test-helper.ts';

let db: NodeBrainDb;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
});

afterEach(() => {
  db.close();
});

test('only a non-echo write to the live epoch moves a document modified time and its listing revision', async () => {
  const observed = await runContentModifiedScenario(db);

  expect(observed.created.modifiedAt).toBe(CONTENT_MODIFIED_SCENARIO_START);
  expect(observed.afterEcho).toEqual(observed.created);
  expect(observed.afterSupersededEpoch).toEqual(observed.created);
  expect(observed.afterEdit).toEqual({
    modifiedAt: CONTENT_MODIFIED_SCENARIO_START + 90_000,
    namespaceRevision: observed.created.namespaceRevision + 1,
  });
});
