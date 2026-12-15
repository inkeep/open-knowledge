import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  getLogger,
  serializeError,
  tracedRenameSync,
  tracedRmSync,
  tracedWriteFileSync,
} from '@inkeep/openknowledge-server';
import type { NodeBrainDb as NodeProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { type BrainSummary, brainSummaryPath } from './brain-summary.ts';

interface StoredBrainSummary {
  readonly brain_id: string;
  readonly name: string;
  readonly root_path: string;
  readonly root_device: string;
  readonly root_inode: string;
  readonly root_volume_uuid: string | null;
  readonly root_birth_ns: string | null;
  readonly state: BrainSummary['state'];
  readonly last_opened_at: number | null;
}

function writeBrainSummary(directory: string, summary: BrainSummary): void {
  const temporary = join(directory, `.summary-${randomUUID()}.tmp`);
  try {
    tracedWriteFileSync(temporary, `${JSON.stringify(summary)}\n`, {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    tracedRenameSync(temporary, brainSummaryPath(directory));
  } finally {
    tracedRmSync(temporary, { force: true });
  }
}

export async function refreshBrainSummary(db: NodeProjectDb, bindingId: string): Promise<void> {
  if (db.file === '' || db.file === ':memory:') return;
  try {
    await db.transaction(
      (tx) => {
        const [row] = tx.query<StoredBrainSummary>(
          `SELECT b.brain_id, brains.name, b.root_path, b.state,
                  m.root_device, m.root_inode, m.root_volume_uuid, m.root_birth_ns,
                  (SELECT max(opened_at) FROM brain_opens WHERE brain_id = b.brain_id) AS last_opened_at
           FROM local_projection_bindings b
           JOIN brains ON brains.brain_id = b.brain_id
           JOIN local_import_manifests m ON m.binding_id = b.binding_id
           WHERE b.binding_id = ?`,
          [bindingId],
        ).rows;
        if (!row) return;

        writeBrainSummary(dirname(db.file), {
          version: 1,
          brainId: row.brain_id,
          name: row.name,
          rootPath: row.root_path,
          rootIdentity: {
            device: row.root_device,
            inode: row.root_inode,
            volumeUuid: row.root_volume_uuid,
            birthNs: row.root_birth_ns,
          },
          state: row.state,
          lastOpenedAtIso:
            row.last_opened_at === null ? null : new Date(row.last_opened_at).toISOString(),
        });
      },
      { mode: 'immediate' },
    );
  } catch (err) {
    try {
      tracedRmSync(brainSummaryPath(dirname(db.file)), { force: true });
    } catch (removalError) {
      getLogger('local-brain').warn(
        {
          err,
          removalErr: serializeError(removalError),
          outcome: 'brain-summary-not-refreshed',
          bindingId,
        },
        'Could not refresh the brain summary or remove it',
      );
      return;
    }
    getLogger('local-brain').warn(
      { err, outcome: 'brain-summary-not-refreshed', bindingId },
      'Could not refresh the brain summary, so it was removed',
    );
  }
}
