import { getLogger, LinkIndexBuildingError } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction, Synchronous } from '../db/contract.ts';
import { LINK_TABLES_BACKFILL_PENDING_SQL } from './backfill.ts';
import { writeLinkIndex } from './index-write.ts';
import { mirrorWaitingSql, waitingRenameReferrers } from './mirror-wait.ts';
import { LINK_RESOLUTION_QUEUED_SQL } from './queue.ts';

const log = getLogger('sqlite-storage:link-readiness');

export type LinkTablesNotReadyCondition = 'import-window' | 'backfill' | 'rename' | 'resolve-queue';

export const LINK_INDEX_BUILDING_RETRY_AFTER_SECONDS = {
  'import-window': 45,
  backfill: 45,
  rename: 2,
  'resolve-queue': 2,
} as const satisfies Record<LinkTablesNotReadyCondition, number>;

export type LinkTablesReadiness =
  | { readonly kind: 'ready' }
  | { readonly kind: 'not-ready'; readonly condition: LinkTablesNotReadyCondition };

export const LINK_RENAME_WINDOW_TTL_MS = 300_000;

const IMPORT_WINDOW = ['import-window', mirrorWaitingSql('import')] as const;
const BACKFILL = [
  'backfill',
  `${LINK_TABLES_BACKFILL_PENDING_SQL} OR ${mirrorWaitingSql('backfill')}`,
] as const;

const CONDITIONS: readonly (readonly [LinkTablesNotReadyCondition, string])[] = [
  IMPORT_WINDOW,
  BACKFILL,
  [
    'rename',
    `EXISTS (SELECT 1 FROM lg_rename WHERE expires_at > ?) OR ${mirrorWaitingSql('rename')}`,
  ],
  ['resolve-queue', LINK_RESOLUTION_QUEUED_SQL],
];

function firstConditionSql(conditions: readonly (readonly [string, string])[]): string {
  return `SELECT CASE
${conditions.map(([condition, sql]) => `  WHEN ${sql} THEN '${condition}'`).join('\n')}
  END AS condition`;
}

export const LINK_TABLES_READINESS_SQL = firstConditionSql(CONDITIONS);

export type RenameFenceNotReadyCondition = 'import-window' | 'backfill' | 'split-pending';

const RENAME_FENCE_CONDITIONS: readonly (readonly [RenameFenceNotReadyCondition, string])[] = [
  IMPORT_WINDOW,
  BACKFILL,
  ['split-pending', 'EXISTS (SELECT 1 FROM link_resolve_pending)'],
];

const RENAME_FENCE_READINESS_SQL = firstConditionSql(RENAME_FENCE_CONDITIONS);

export function renameFenceNotReady(
  tx: BrainTransaction,
): RenameFenceNotReadyCondition | undefined {
  return (
    tx.query<{ condition: RenameFenceNotReadyCondition | null }>(RENAME_FENCE_READINESS_SQL).rows[0]
      ?.condition ?? undefined
  );
}

export function linkTablesReadiness(tx: BrainTransaction, now: number): LinkTablesReadiness {
  const condition = tx.query<{ condition: LinkTablesNotReadyCondition | null }>(
    LINK_TABLES_READINESS_SQL,
    [now],
  ).rows[0]?.condition;
  return condition === null || condition === undefined
    ? { kind: 'ready' }
    : { kind: 'not-ready', condition };
}

function openRenameWindows(tx: BrainTransaction, now: number): number {
  return (
    tx.query<{ windows: number }>(
      'SELECT count(*) AS windows FROM lg_rename WHERE expires_at > ?',
      [now],
    ).rows[0]?.windows ?? 0
  );
}

export async function readWhenLinkTablesReady<T>(
  db: BrainDb,
  read: (tx: BrainTransaction) => Synchronous<T>,
  warm?: () => Promise<void>,
): Promise<T> {
  if (warm !== undefined) {
    const readiness = await db.transaction((tx) => linkTablesReadiness(tx, db.now()), {
      mode: 'deferred',
    });
    if (readiness.kind === 'not-ready') await warm();
  }
  return db.transaction(
    (tx) => {
      const readiness = linkTablesReadiness(tx, db.now());
      if (readiness.kind === 'not-ready') {
        const retryAfterSeconds = LINK_INDEX_BUILDING_RETRY_AFTER_SECONDS[readiness.condition];
        log.info(
          {
            condition: readiness.condition,
            retryAfterSeconds,
            ...(readiness.condition === 'rename'
              ? {
                  openRenameWindows: openRenameWindows(tx, db.now()),
                  waitingReferrers: waitingRenameReferrers(tx),
                }
              : {}),
          },
          'link read refused while the link tables are not ready',
        );
        throw new LinkIndexBuildingError(retryAfterSeconds);
      }
      return read(tx);
    },
    { mode: 'deferred' },
  );
}

export function openLinkRenameWindow(
  tx: BrainTransaction,
  renameId: string,
  now: number,
  ttlMs: number = LINK_RENAME_WINDOW_TTL_MS,
): void {
  writeLinkIndex(tx, 'DELETE FROM lg_rename WHERE expires_at <= ?', [now]);
  tx.query(
    `INSERT INTO lg_rename (rename_id, expires_at) VALUES (?, ?)
       ON CONFLICT (rename_id) DO UPDATE SET expires_at = excluded.expires_at`,
    [renameId, now + ttlMs],
  );
}

export function closeLinkRenameWindow(tx: BrainTransaction, renameId: string): void {
  writeLinkIndex(tx, 'DELETE FROM lg_rename WHERE rename_id = ?', [renameId]);
}
