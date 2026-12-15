import type { Lease, LeaseHandle } from '@inkeep/openknowledge-server/storage-runtime';
import {
  getLogger,
  incrementWriterLeaseLost,
  WRITE_LEASE_LOST_ERROR_NAME,
  withSpan,
  withSpanSync,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainQueryable, BrainTransaction } from '../db/open.ts';

const log = getLogger('sqlite-storage:lease');

export class LeaseHeldError extends Error {
  readonly leaseKey: string;
  readonly holderId: string;

  constructor(leaseKey: string, holderId: string) {
    super(`lease ${leaseKey} is held by another live holder`);
    this.leaseKey = leaseKey;
    this.holderId = holderId;
    this.name = 'LeaseHeldError';
  }
}

export class FenceTokenChangedError extends Error {
  readonly leaseKey: string;
  readonly held: number;
  readonly current: number | null;

  constructor(leaseKey: string, held: number, current: number | null) {
    super(`fence token for lease ${leaseKey} moved from ${held} to ${current ?? 'none'}`);
    this.leaseKey = leaseKey;
    this.held = held;
    this.current = current;
    this.name = WRITE_LEASE_LOST_ERROR_NAME;
  }
}

const LEASE_ACQUIRE_SPAN = 'persistence.cloud.lease.acquire';
const LEASE_FENCE_REJECT_SPAN = 'persistence.cloud.lease.fence_reject';
const ATTR_LEASE_OUTCOME = 'persistence.cloud.lease.outcome';
const ATTR_LEASE_FENCE_TOKEN = 'persistence.cloud.lease.fence_token';

type LeaseAcquireOutcome = 'fresh' | 'reacquire' | 'steal';
function classifyAcquire(priorHolder: string | null, holderId: string): LeaseAcquireOutcome {
  if (priorHolder === null) return 'fresh';
  return priorHolder === holderId ? 'reacquire' : 'steal';
}

export type LeaseQueryExecutor = BrainQueryable;
export type SyncLeaseQueryExecutor = BrainTransaction;

export interface SqliteLeaseOptions {
  readonly db: BrainDb;
  readonly leaseKey: string;
  readonly holderId: string;
  readonly ttlMs: number;
  readonly heartbeatIntervalMs?: number;
  readonly takeover?: boolean;
}

interface HandleInit {
  readonly db: BrainDb;
  readonly leaseKey: string;
  readonly ttlMs: number;
  readonly fenceToken: number;
  readonly heartbeatIntervalMs: number | undefined;
}

export class SqliteLeaseHandle implements LeaseHandle {
  readonly fenceToken: number;

  private readonly db: BrainDb;
  private readonly leaseKey: string;
  private readonly ttlMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private state: 'held' | 'draining' | 'released' | 'lost' = 'held';
  private inflightRenew: Promise<boolean> | null = null;

  constructor(init: HandleInit) {
    this.db = init.db;
    this.leaseKey = init.leaseKey;
    this.ttlMs = init.ttlMs;
    this.fenceToken = init.fenceToken;
    if (init.heartbeatIntervalMs != null) {
      this.timer = setInterval(() => {
        void this.heartbeatTick();
      }, init.heartbeatIntervalMs);
      this.timer.unref();
    }
  }

  async renew(): Promise<boolean> {
    const expiresAt = this.db.now() + this.ttlMs;
    const result = await this.db.transaction((tx) =>
      tx.query(
        `UPDATE leases SET expires_at = $3
        WHERE lease_key = $1 AND fence_token = $2`,
        [this.leaseKey, this.fenceToken, expiresAt],
      ),
    );
    return result.rowCount === 1;
  }

  async assertFenceToken(executor: LeaseQueryExecutor = this.db): Promise<void> {
    const { rows } = await executor.query<{ fence_token: unknown }>(
      `SELECT fence_token FROM leases WHERE lease_key = $1`,
      [this.leaseKey],
    );
    this.checkFenceToken(rows[0]?.fence_token);
  }

  assertFenceTokenSync(executor: SyncLeaseQueryExecutor): undefined {
    const { rows } = executor.query<{ fence_token: unknown }>(
      `SELECT fence_token FROM leases WHERE lease_key = $1`,
      [this.leaseKey],
    );
    this.checkFenceToken(rows[0]?.fence_token);
    return undefined;
  }

  private checkFenceToken(raw: unknown): void {
    const current = raw == null ? null : Number(raw);
    if (current !== this.fenceToken) {
      withSpanSync(
        LEASE_FENCE_REJECT_SPAN,
        { attributes: { [ATTR_LEASE_FENCE_TOKEN]: this.fenceToken } },
        () => {
          throw new FenceTokenChangedError(this.leaseKey, this.fenceToken, current);
        },
      );
    }
  }

  markDraining(): Promise<void> {
    if (this.state === 'held') {
      this.state = 'draining';
    }
    return Promise.resolve();
  }

  async release(): Promise<void> {
    this.stopTimer();
    if (this.state === 'released') {
      return;
    }
    this.state = 'released';
    await this.inflightRenew?.catch((err: unknown) => {
      log.debug(
        { err, leaseKey: this.leaseKey },
        'cloud storage in-flight lease renew failed during release; ignoring',
      );
    });
    await this.db.transaction((tx) =>
      tx.query(`UPDATE leases SET expires_at = $3 WHERE lease_key = $1 AND fence_token = $2`, [
        this.leaseKey,
        this.fenceToken,
        this.db.now(),
      ]),
    );
  }

  private async heartbeatTick(): Promise<void> {
    if (this.state !== 'held' && this.state !== 'draining') {
      return;
    }
    const renewal = this.renew();
    this.inflightRenew = renewal;
    try {
      const renewed = await renewal;
      if (!renewed && (this.state === 'held' || this.state === 'draining')) {
        log.error(
          { leaseKey: this.leaseKey, fenceToken: this.fenceToken },
          'cloud storage lease lost; the fence token moved to another holder',
        );
        incrementWriterLeaseLost();
        this.state = 'lost';
        this.stopTimer();
      }
    } catch (err) {
      log.warn({ err, leaseKey: this.leaseKey }, 'cloud storage lease renew failed; will retry');
    } finally {
      if (this.inflightRenew === renewal) this.inflightRenew = null;
    }
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export class SqliteLease implements Lease {
  private readonly db: BrainDb;
  private readonly leaseKey: string;
  private readonly holderId: string;
  private readonly ttlMs: number;
  private readonly heartbeatIntervalMs: number | undefined;
  private readonly takeover: boolean;

  constructor(options: SqliteLeaseOptions) {
    this.db = options.db;
    this.leaseKey = options.leaseKey;
    this.holderId = options.holderId;
    this.ttlMs = options.ttlMs;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs;
    this.takeover = options.takeover === true;
  }

  async acquire(): Promise<SqliteLeaseHandle> {
    return withSpan(LEASE_ACQUIRE_SPAN, {}, async (span) => {
      const now = this.db.now();
      const expiresAt = now + this.ttlMs;
      const { fenceToken, priorHolder, priorUnexpired } = await this.db.transaction((conn) => {
        const before = conn.query<{ holder_id: unknown; expires_at: unknown }>(
          'SELECT holder_id, expires_at FROM leases WHERE lease_key = $1',
          [this.leaseKey],
        );
        const written = conn.query<{ fence_token: number }>(
          `INSERT INTO leases (lease_key, holder_id, fence_token, acquired_at, expires_at)
           VALUES ($1, $2, 1, $3, $4)
           ON CONFLICT (lease_key) DO UPDATE
             SET holder_id = excluded.holder_id,
                 fence_token = leases.fence_token + 1,
                 acquired_at = $3,
                 expires_at = $4
             WHERE $5 = 1 OR leases.holder_id = excluded.holder_id OR leases.expires_at <= $3
           RETURNING fence_token`,
          [this.leaseKey, this.holderId, now, expiresAt, this.takeover ? 1 : 0],
        );
        const raw = before.rows[0]?.holder_id;
        const priorExpiry = before.rows[0]?.expires_at;
        return {
          fenceToken: written.rows[0]?.fence_token,
          priorHolder: raw == null ? null : String(raw),
          priorUnexpired: priorExpiry != null && Number(priorExpiry) > now,
        };
      });
      if (fenceToken === undefined) {
        throw new LeaseHeldError(this.leaseKey, this.holderId);
      }
      const outcome = classifyAcquire(priorHolder, this.holderId);
      if (outcome === 'steal' && priorUnexpired) {
        log.warn(
          { leaseKey: this.leaseKey, priorHolder, fenceToken },
          'took over a lease left by another holder',
        );
      }
      span.setAttribute(ATTR_LEASE_OUTCOME, outcome);
      span.setAttribute(ATTR_LEASE_FENCE_TOKEN, fenceToken);
      return new SqliteLeaseHandle({
        db: this.db,
        leaseKey: this.leaseKey,
        ttlMs: this.ttlMs,
        fenceToken,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
      });
    });
  }
}
