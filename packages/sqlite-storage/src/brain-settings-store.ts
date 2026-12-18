import type { DatabaseSettingsStore, StoredValues } from '@inkeep/openknowledge-core/settings';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainQueryResult } from './db/contract.ts';

export interface BrainSettingsStoreOptions {
  readonly db: BrainDb;
  readonly brainId: string;
  readonly authority?: BrainActionAuthority;
}

interface SettingRow {
  readonly name: string;
  readonly value: string;
}

const SELECT_SETTINGS = 'SELECT name, value FROM brain_settings WHERE brain_id = ?';

function valuesOf({ rows }: BrainQueryResult<SettingRow>, names: readonly string[]): StoredValues {
  const asked = new Set(names);
  return Object.fromEntries(
    rows
      .filter((row) => asked.has(row.name))
      .map((row) => [row.name, JSON.parse(row.value) as unknown]),
  );
}

export function createBrainSettingsStore(
  options: BrainSettingsStoreOptions,
): DatabaseSettingsStore {
  const { db, brainId, authority } = options;
  return {
    async load(names) {
      return {
        kind: 'stored',
        values: valuesOf(await db.query<SettingRow>(SELECT_SETTINGS, [brainId]), names),
      };
    },
    apply(names, decide, snapshot) {
      return db.transaction((tx) => {
        const read = () => tx.query<SettingRow>(SELECT_SETTINGS, [brainId]);
        const current = read();
        const toStore = decide(valuesOf(current, names));
        if (toStore === undefined)
          return {
            kind: 'unchanged',
            stored: { kind: 'stored', values: valuesOf(current, snapshot) },
          };
        assertBrainMutationAuthority(authority);
        for (const [name, value] of Object.entries(toStore.set))
          tx.query(
            'INSERT INTO brain_settings(brain_id, name, value) VALUES(?, ?, ?) ON CONFLICT(brain_id, name) DO UPDATE SET value = excluded.value',
            [brainId, name, JSON.stringify(value)],
          );
        for (const name of toStore.reset)
          tx.query('DELETE FROM brain_settings WHERE brain_id = ? AND name = ?', [brainId, name]);
        return { kind: 'stored', stored: { kind: 'stored', values: valuesOf(read(), snapshot) } };
      });
    },
  };
}
