import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import {
  EXPECTED_APPEND_LINEAGE_OBSERVATIONS,
  runAppendLineageScenario,
} from './append-lineage-scenario.test-helper.ts';

test('appends refuse deleted or replaced lineages and serialize expected-only and catalog-only commits behind the document chain', async () => {
  const db = openNodeSqliteDb(':memory:');
  try {
    await applyLocalBrainMigrations(db);
    expect(await runAppendLineageScenario(db, randomUUID())).toEqual(
      EXPECTED_APPEND_LINEAGE_OBSERVATIONS,
    );
  } finally {
    db.close();
  }
});
