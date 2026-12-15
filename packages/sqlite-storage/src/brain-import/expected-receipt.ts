import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  assertBrainImportTargetEmpty,
  sealBrainImport,
} from './apply.ts';
import type { BrainImportBatch, BrainImportManifest } from './format.ts';
import { normalizeOwnerLocalIds } from './principals.ts';
import { type BrainImportReceipt, computeBrainImportReceipt } from './receipt.ts';

export interface ExpectedImportReceiptOptions {
  readonly ownerSubject: string;
  readonly nativeBinding?: string;
  readonly now?: number;
}

export async function computeExpectedImportReceipt(
  manifest: BrainImportManifest,
  batches: AsyncIterable<BrainImportBatch> | Iterable<BrainImportBatch>,
  options: ExpectedImportReceiptOptions,
): Promise<BrainImportReceipt> {
  assertBrainImportManifest(manifest);
  const db = openNodeSqliteDb(
    ':memory:',
    options.nativeBinding === undefined ? {} : { nativeBinding: options.nativeBinding },
  );
  try {
    await applyLocalBrainMigrations(db);
    const brainId = generateResourceId('brain');
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'expected']);
      tx.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'okcloud')",
        [options.ownerSubject],
      );
      assertBrainImportTargetEmpty(tx);
    });
    const context = {
      brainId,
      principals: {
        ownerSubject: options.ownerSubject,
        ownerLocalIds: normalizeOwnerLocalIds(manifest.ownerLocalIds),
      },
    };
    for await (const batch of batches)
      await db.transaction((tx) => applyBrainImportBatch(tx, batch, context));
    await db.transaction((tx) => sealBrainImport(tx, { brainId, now: options.now ?? Date.now() }), {
      alarmScheduling: true,
    });
    return await db.transaction((tx) => computeBrainImportReceipt(tx));
  } finally {
    db.close();
  }
}
