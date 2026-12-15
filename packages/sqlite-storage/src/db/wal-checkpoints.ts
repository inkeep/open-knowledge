import { getLogger } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainQueryable } from './contract.ts';

const log = getLogger('sqlite-storage:wal-checkpoints');

export const BULK_WRITE_CHECKPOINT_PAGES = 16_384;

export async function raiseWalCheckpointSize(
  db: BrainQueryable,
  context: Readonly<Record<string, unknown>>,
): Promise<() => Promise<void>> {
  const previous = (await db.query<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint'))
    .rows[0]?.wal_autocheckpoint;
  if (previous === undefined) throw new Error('The brain database reports no checkpoint size');
  await db.query(`PRAGMA wal_autocheckpoint = ${BULK_WRITE_CHECKPOINT_PAGES}`);
  return async () => {
    try {
      await db.query(`PRAGMA wal_autocheckpoint = ${previous}`);
    } catch (error) {
      log.warn(
        { ...context, err: error, outcome: 'checkpoint-size-kept' },
        'This connection keeps its larger checkpoint size',
      );
    }
    try {
      await db.query('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      log.warn(
        { ...context, err: error, outcome: 'wal-not-truncated' },
        'The write-ahead log was not truncated after the larger checkpoint size',
      );
    }
  };
}
