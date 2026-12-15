import { SkillLockEntrySchema } from '@inkeep/openknowledge-core';
import {
  assertBrainMutationAuthority,
  type SkillImportRecordStore,
  type SkillImportRecords,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb } from './db/open.ts';

const SELECT_RECORDS =
  'SELECT skill_name, entry_json FROM skill_imports WHERE brain_id = ? ORDER BY skill_name';

function parsedRecords(
  rows: readonly { readonly skill_name: string; readonly entry_json: string }[],
): SkillImportRecords {
  const records: Record<string, SkillImportRecords[string]> = {};
  for (const row of rows) {
    const entry = SkillLockEntrySchema.safeParse(JSON.parse(row.entry_json));
    if (entry.success) records[row.skill_name] = entry.data;
  }
  return records;
}

export function createSkillImportRecordStore(db: BrainDb, brainId: string): SkillImportRecordStore {
  return {
    async read() {
      const { rows } = await db.query<{ skill_name: string; entry_json: string }>(SELECT_RECORDS, [
        brainId,
      ]);
      return parsedRecords(rows);
    },
    async change(update, authority) {
      await db.transaction((tx) => {
        assertBrainMutationAuthority(authority);
        const current = parsedRecords(
          tx.query<{ skill_name: string; entry_json: string }>(SELECT_RECORDS, [brainId]).rows,
        );
        const next = update(current);
        for (const name of Object.keys(current))
          if (!Object.hasOwn(next, name))
            tx.query('DELETE FROM skill_imports WHERE brain_id = ? AND skill_name = ?', [
              brainId,
              name,
            ]);
        for (const [name, entry] of Object.entries(next)) {
          const json = JSON.stringify(entry);
          if (Object.hasOwn(current, name) && JSON.stringify(current[name]) === json) continue;
          tx.query(
            'INSERT INTO skill_imports(brain_id, skill_name, entry_json) VALUES(?, ?, ?) ON CONFLICT(brain_id, skill_name) DO UPDATE SET entry_json = excluded.entry_json, updated_at = excluded.updated_at',
            [brainId, name, json],
          );
        }
      });
    },
  };
}
