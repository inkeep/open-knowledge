import { getLogger } from '@inkeep/openknowledge-server';
import {
  linkTablesBackfillDueQuery,
  runLinkTablesBackfill,
} from '@inkeep/openknowledge-sqlite-storage/link-tables/backfill';
import {
  mirrorWaitDueQuery,
  settleMirrorWaits,
} from '@inkeep/openknowledge-sqlite-storage/link-tables/mirror-wait';
import {
  linkResolveQueueDueQuery,
  runLinkResolveQueue,
} from '@inkeep/openknowledge-sqlite-storage/link-tables/queue';
import { rearmParkedLinkTables } from '@inkeep/openknowledge-sqlite-storage/link-tables/rearm';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';

const RETRY_BASE_MS = 2_000;
const MAX_RETRY_DELAY_MS = 60_000;
const WRITE_SETTLE_MS = 50;
const CLOSE_JOIN_MS = 5_000;

export const retryDelayMs = (failures: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** (failures - 1), MAX_RETRY_DELAY_MS);

export const closeJoinBudgetMs = (budgetMs: number | undefined): number =>
  Math.min(CLOSE_JOIN_MS, budgetMs ?? CLOSE_JOIN_MS);

export async function joinPassWithin(running: Promise<unknown>, budgetMs: number): Promise<void> {
  const stoppedWaiting = Promise.withResolvers<void>();
  const bound = setTimeout(stoppedWaiting.resolve, budgetMs);
  bound.unref?.();
  try {
    await Promise.race([running, stoppedWaiting.promise]);
  } finally {
    clearTimeout(bound);
  }
}

export function linkReadWarmer(options: {
  readonly mirrorWaitingPages: () => Promise<unknown>;
  readonly settle: () => Promise<void>;
  readonly budgetMs: number;
}): () => Promise<void> {
  return () =>
    joinPassWithin(
      options
        .mirrorWaitingPages()
        .catch((error: unknown) => {
          getLogger('link-upkeep').warn(
            { err: error },
            'A link read could not mirror the pages the link tables wait for; it settles them as they are',
          );
        })
        .then(() => options.settle()),
      options.budgetMs,
    );
}

const LINK_OWNERS: readonly {
  readonly work: string;
  readonly run: (db: NodeBrainDb) => Promise<unknown>;
}[] = [
  { work: 'settle-mirror-waits', run: (db) => settleMirrorWaits(db) },
  { work: 'resolve-links', run: (db) => runLinkResolveQueue(db) },
  { work: 'backfill-link-tables', run: (db) => runLinkTablesBackfill(db) },
];

const LINK_DUE_SQL = `SELECT MIN(due) AS due FROM (${[
  linkResolveQueueDueQuery(),
  linkTablesBackfillDueQuery(),
  mirrorWaitDueQuery(),
]
  .map((query) => query.due)
  .join(' UNION ALL ')})`;

export interface LinkPassState {
  failures: number;
  retryAt: number;
  rearmed: boolean;
}

export async function runLinkPass(
  db: NodeBrainDb,
  state: LinkPassState,
  isClosed: () => boolean,
): Promise<number | undefined> {
  const log = getLogger('link-upkeep');
  if (db.now() < state.retryAt) return state.retryAt;
  let failed = false;
  if (!state.rearmed)
    try {
      await db.transaction((tx) => rearmParkedLinkTables(tx, db.now()), { mode: 'immediate' });
      state.rearmed = true;
    } catch (error) {
      failed = true;
      log.warn({ err: error }, 'Parked link work could not be re-armed; it is retried later');
    }
  for (const owner of LINK_OWNERS) {
    if (isClosed()) return undefined;
    try {
      await owner.run(db);
    } catch (error) {
      failed = true;
      log.warn({ err: error, work: owner.work }, 'A link index pass failed; it is retried later');
    }
  }
  let due: number | undefined;
  try {
    due = (await db.query<{ due: number | null }>(LINK_DUE_SQL)).rows[0]?.due ?? undefined;
  } catch (error) {
    failed = true;
    due = db.now();
    log.warn({ err: error }, 'The link index could not read its next due work');
  }
  if (!failed) {
    state.failures = 0;
    state.retryAt = 0;
    return due;
  }
  state.failures += 1;
  state.retryAt = db.now() + retryDelayMs(state.failures);
  return due === undefined ? undefined : Math.max(due, state.retryAt);
}

export interface LinkUpkeepOptions {
  readonly db: NodeBrainDb;
  readonly closeBudgetMs?: number;
}

export interface LinkUpkeep {
  settle(): Promise<void>;
  close(): Promise<void>;
}

export function startLinkUpkeep(options: LinkUpkeepOptions): LinkUpkeep {
  const { db } = options;
  const state: LinkPassState = { failures: 0, retryAt: 0, rearmed: false };
  const closeJoinMs = closeJoinBudgetMs(options.closeBudgetMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Number.POSITIVE_INFINITY;
  let pass: Promise<number | undefined> | undefined;
  let nudged = false;
  let closed = false;

  const schedule = (at: number): void => {
    if (closed) return;
    if (timer !== undefined && timerAt <= at) return;
    if (timer !== undefined) clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(run, Math.max(0, at - db.now()));
    timer.unref?.();
  };

  const run = (): void => {
    timer = undefined;
    timerAt = Number.POSITIVE_INFINITY;
    if (pass !== undefined) return;
    nudged = false;
    pass = runLinkPass(db, state, () => closed).then((due) => {
      pass = undefined;
      if (nudged) schedule(db.now() + WRITE_SETTLE_MS);
      else if (due !== undefined) schedule(due);
      return due;
    });
  };

  const stopWrites = db.onWrites((written) => {
    if (!written.has('document-head') && !written.has('link-index') && !written.has('document'))
      return;
    nudged = true;
    schedule(db.now() + WRITE_SETTLE_MS);
  });

  schedule(db.now());

  return {
    async settle() {
      if (closed) return;
      for (;;) {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        timerAt = Number.POSITIVE_INFINITY;
        const running = pass;
        if (running !== undefined) {
          await running;
          continue;
        }
        run();
        const due = await pass;
        if (due === undefined || due > db.now()) return;
      }
    },
    async close() {
      closed = true;
      stopWrites();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (pass !== undefined) await joinPassWithin(pass, closeJoinMs);
    },
  };
}
