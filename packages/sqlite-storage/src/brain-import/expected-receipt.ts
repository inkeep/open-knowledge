import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  assertBrainImportTargetEmpty,
  type ImportedContentRules,
  sealBrainImport,
} from './apply.ts';
import type { BrainImportBatch, BrainImportManifest } from './format.ts';
import { type ImportPrincipalMode, normalizeOwnerLocalIds } from './principals.ts';
import {
  type BrainImportReceipt,
  computeBrainImportReceipt,
  type OversizedPages,
} from './receipt.ts';

export interface ExpectedImportReceiptOptions {
  readonly ownerSubject: string;
  readonly principalMode?: ImportPrincipalMode;
  readonly oversizedPages?: OversizedPages;
  readonly contentRules?: ImportedContentRules;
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
    const contentRules = options.contentRules ?? 'refuse';
    const context = {
      brainId,
      contentRules,
      principals: {
        ownerSubject: options.ownerSubject,
        ownerLocalIds: normalizeOwnerLocalIds(manifest.ownerLocalIds),
        ...(options.principalMode === undefined ? {} : { mode: options.principalMode }),
      },
    };
    for await (const batch of batches)
      await db.transaction((tx) => applyBrainImportBatch(tx, batch, context));
    await db.transaction(
      (tx) => sealBrainImport(tx, { brainId, now: options.now ?? Date.now(), contentRules }),
      { alarmScheduling: true },
    );
    return await db.transaction((tx) =>
      computeBrainImportReceipt(
        tx,
        options.oversizedPages === undefined ? {} : { oversizedPages: options.oversizedPages },
      ),
    );
  } finally {
    db.close();
  }
}
