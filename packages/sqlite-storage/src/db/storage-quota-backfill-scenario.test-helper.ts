import type { BrainQueryable } from './contract.ts';

export async function storedObjects(
  db: BrainQueryable,
  brainIds: readonly string[],
): Promise<readonly { brain_id: string; stored_key: string; byte_length: number }[]> {
  const { rows } = await db.query<{ brain_id: string; stored_key: string; byte_length: number }>(
    `SELECT brain_id, stored_key, byte_length FROM stored_objects
      WHERE brain_id IN (${brainIds.map(() => '?').join(', ')})
      ORDER BY brain_id, stored_key`,
    brainIds,
  );
  return rows;
}

export async function committedAssetBytes(
  db: BrainQueryable,
): Promise<Readonly<Record<string, number>>> {
  const { rows } = await db.query<{ brain_id: string; committed_asset_bytes: number }>(
    'SELECT brain_id, committed_asset_bytes FROM brains ORDER BY brain_id',
  );
  return Object.fromEntries(rows.map((row) => [row.brain_id, row.committed_asset_bytes]));
}
