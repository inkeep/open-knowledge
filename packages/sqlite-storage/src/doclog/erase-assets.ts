import type { BrainTransaction } from '../db/contract.ts';
import { ASSET_DUE_AT_SQL, eraseFinishedUploads } from './cleanup-purged.ts';
import type { ErasedItemRecorder } from './erased-items.ts';
import { queueObjectDelete, queueObjectDeleteUnlessQueued } from './object-deletes.ts';

const ASSETS_PER_PASS = 200;

export const STORED_KEYS_PER_PASS = 200;

const DERIVED_KEY_PREFIX = 'assets/sha256-';

export const EFFECTIVE_KEY = (alias: string) =>
  `CASE WHEN ${alias}.stored_key = '' THEN '${DERIVED_KEY_PREFIX}' || ${alias}.sha256 || '.' || ${alias}.ext ELSE ${alias}.stored_key END`;

export const DUE_ASSET_SQL = `a.deleted_at IS NOT NULL AND ${ASSET_DUE_AT_SQL} <= ?`;

function filesInUse(
  tx: BrainTransaction,
  brainId: string,
  storedKeys: readonly string[],
): ReadonlySet<string> {
  const keys = 'SELECT value FROM json_each($2)';
  const derivedKeyDigests = `SELECT substr(value, ${DERIVED_KEY_PREFIX.length + 1}, 64) FROM json_each($2)`;
  const heldByAsset = `a.brain_id = $1 AND ${EFFECTIVE_KEY('a')} IN (${keys})`;
  return new Set(
    tx
      .query<{ stored_key: string }>(
        `SELECT ${EFFECTIVE_KEY('a')} AS stored_key FROM assets a
          WHERE a.stored_key IN (${keys}) AND ${heldByAsset}
         UNION
         SELECT ${EFFECTIVE_KEY('a')} FROM assets a
          WHERE a.sha256 IN (${derivedKeyDigests}) AND ${heldByAsset}
         UNION
         SELECT v.stored_key FROM asset_versions v JOIN assets a ON a.asset_id = v.asset_id
          WHERE a.brain_id = $1 AND v.stored_key IN (${keys})
         UNION
         SELECT u.stored_key FROM uploads u
          WHERE u.brain_id = $1 AND u.state IN ('uploading', 'unfinished')
            AND u.stored_key IN (${keys})`,
        [brainId, JSON.stringify(storedKeys)],
      )
      .rows.map((row) => row.stored_key),
  );
}

function forgetCharge(tx: BrainTransaction, brainId: string, storedKey: string): number | null {
  const removed = tx.query<{ byte_length: number }>(
    'DELETE FROM stored_objects WHERE brain_id = $1 AND stored_key = $2 RETURNING byte_length',
    [brainId, storedKey],
  ).rows[0];
  if (removed === undefined) return null;
  const byteLength = Number(removed.byte_length);
  tx.query(
    'UPDATE brains SET committed_asset_bytes = MAX(0, committed_asset_bytes - $1) WHERE brain_id = $2',
    [byteLength, brainId],
  );
  return byteLength;
}

function forgetFile(tx: BrainTransaction, brainId: string, storedKey: string, now: number): void {
  const byteLength = forgetCharge(tx, brainId, storedKey);
  if (byteLength === null) return;
  queueObjectDelete(tx, brainId, storedKey, byteLength, now);
}

export function releaseUnusedFile(
  tx: BrainTransaction,
  brainId: string,
  file: { readonly storedKey: string; readonly byteLength: number },
  now: number,
): void {
  if (filesInUse(tx, brainId, [file.storedKey]).size > 0) return;
  const charged = forgetCharge(tx, brainId, file.storedKey);
  queueObjectDeleteUnlessQueued(tx, brainId, file.storedKey, charged ?? file.byteLength, now);
  tx.wrote('stored-object');
}

function settledClause(gate: string | undefined): string {
  return gate === undefined ? '' : ` AND (${gate})`;
}

export function dueAssetExists(tx: BrainTransaction, now: number, gate?: string): boolean {
  return (
    tx.query(`SELECT 1 FROM assets a WHERE ${DUE_ASSET_SQL}${settledClause(gate)} LIMIT 1`, [now])
      .rows.length > 0
  );
}

export function eraseDueAssets(
  tx: BrainTransaction,
  now: number,
  recorder: ErasedItemRecorder | undefined,
  gate?: string,
  onErased?: (tx: BrainTransaction, assetId: string) => void,
): number {
  const due = tx.query<{ asset_id: string; brain_id: string }>(
    `SELECT a.asset_id, a.brain_id FROM assets a WHERE ${DUE_ASSET_SQL}${settledClause(gate)}
      ORDER BY a.deleted_at, a.asset_id LIMIT ?`,
    [now, ASSETS_PER_PASS],
  ).rows;
  if (due.length === 0) return 0;
  const candidates = new Map<string, string>();
  const erased: string[] = [];
  for (const { asset_id, brain_id } of due) {
    const keys = tx.query<{ stored_key: string }>(
      `SELECT ${EFFECTIVE_KEY('a')} AS stored_key FROM assets a WHERE a.asset_id = $1
       UNION SELECT ${EFFECTIVE_KEY('v')} FROM asset_versions v WHERE v.asset_id = $1`,
      [asset_id],
    ).rows;
    if (erased.length > 0 && candidates.size + keys.length > STORED_KEYS_PER_PASS) break;
    for (const { stored_key } of keys) candidates.set(stored_key, brain_id);
    recorder?.record('asset', asset_id);
    tx.query('DELETE FROM asset_versions WHERE asset_id = $1', [asset_id]);
    tx.query('DELETE FROM catalog_events WHERE asset_id = $1', [asset_id]);
    tx.query('DELETE FROM assets WHERE asset_id = $1', [asset_id]);
    onErased?.(tx, asset_id);
    erased.push(asset_id);
  }
  eraseFinishedUploads(tx, 'asset_id', erased);
  const byBrain = Map.groupBy(candidates, ([, brainId]) => brainId);
  for (const [brainId, entries] of byBrain) {
    const storedKeys = entries.map(([storedKey]) => storedKey);
    const inUse = filesInUse(tx, brainId, storedKeys);
    for (const storedKey of storedKeys)
      if (!inUse.has(storedKey)) forgetFile(tx, brainId, storedKey, now);
  }
  tx.wrote('asset');
  tx.wrote('stored-object');
  return erased.length;
}
