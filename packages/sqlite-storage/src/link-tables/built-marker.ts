import { LINK_INDEX_VERSION } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { writeLinkIndex } from './index-write.ts';

const BUILT_VERSION_KEY = 'built_version';

export const LINK_TABLES_VERSION = `${LINK_INDEX_VERSION}.6`;

export const LINK_TABLES_NOT_BUILT_SQL = `NOT EXISTS (SELECT 1 FROM lg_state
  WHERE key = '${BUILT_VERSION_KEY}' AND value = '${LINK_TABLES_VERSION}')`;

export function markEmptyLinkTablesBuilt(tx: BrainTransaction): void {
  writeLinkIndex(
    tx,
    `INSERT INTO lg_state (key, value)
       SELECT '${BUILT_VERSION_KEY}', '${LINK_TABLES_VERSION}' WHERE NOT EXISTS (SELECT 1 FROM docs)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );
}

export function markLinkTablesBuilt(tx: BrainTransaction): void {
  writeLinkIndex(
    tx,
    `INSERT INTO lg_state (key, value) VALUES ('${BUILT_VERSION_KEY}', '${LINK_TABLES_VERSION}')
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );
}
