import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ReviewSnapshot } from '../review-snapshot.ts';

export const RETAINED_REVIEW_REVISIONS = 4;

export interface StoredReview {
  readonly reviewId: string;
  readonly revision: string;
  readonly sequence: number;
  readonly policyVersion: number;
  readonly snapshot: unknown;
  readonly createdMs: number;
}

export interface KeptPaused {
  readonly revision: string;
  readonly atMs: number;
}

class BindingReviewStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingReviewStateError';
  }
}

function text(value: SQLOutputValue | undefined, column: string): string {
  if (typeof value !== 'string' || value === '')
    throw new BindingReviewStateError(`binding review column ${column} is not text`);
  return value;
}

function count(value: SQLOutputValue | undefined, column: string): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0)
    throw new BindingReviewStateError(`binding review column ${column} is not a count`);
  return number;
}

function parsed(raw: SQLOutputValue | undefined): unknown {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function storedReview(row: Record<string, SQLOutputValue>): StoredReview {
  return {
    reviewId: text(row.review_id, 'review_id'),
    revision: text(row.revision, 'revision'),
    sequence: count(row.sequence, 'sequence'),
    policyVersion: count(row.policy_version, 'policy_version'),
    snapshot: parsed(row.snapshot),
    createdMs: count(row.created_at, 'created_at'),
  };
}

export class BindingReviewStore {
  readonly #db: DatabaseSync;
  readonly #workspaceId: string;
  readonly #now: () => number;

  constructor(db: DatabaseSync, workspaceId: string, now: () => number = Date.now) {
    this.#db = db;
    this.#workspaceId = workspaceId;
    this.#now = now;
  }

  current(): StoredReview | null {
    const row = this.#db
      .prepare(
        `SELECT review_id, revision, sequence, policy_version, snapshot, created_at
         FROM binding_review WHERE workspace_id = ? AND is_current = 1`,
      )
      .get(this.#workspaceId);
    return row === undefined ? null : storedReview(row);
  }

  history(): StoredReview[] {
    return this.#db
      .prepare(
        `SELECT review_id, revision, sequence, policy_version, snapshot, created_at
         FROM binding_review WHERE workspace_id = ? AND is_current = 0
         ORDER BY sequence DESC, created_at DESC`,
      )
      .all(this.#workspaceId)
      .map(storedReview);
  }

  nextSequence(): number {
    return this.#atomically(() => {
      this.#ensureState();
      const row = this.#db
        .prepare('SELECT next_sequence FROM binding_review_state WHERE workspace_id = ?')
        .get(this.#workspaceId);
      const sequence = count(row?.next_sequence, 'next_sequence');
      this.#db
        .prepare(
          `UPDATE binding_review_state SET next_sequence = ?, updated_at = ? WHERE workspace_id = ?`,
        )
        .run(sequence + 1, this.#now(), this.#workspaceId);
      return sequence;
    });
  }

  record(snapshot: ReviewSnapshot): void {
    this.#atomically(() => {
      this.#db
        .prepare(
          'UPDATE binding_review SET is_current = 0 WHERE workspace_id = ? AND is_current = 1',
        )
        .run(this.#workspaceId);
      this.#db
        .prepare(
          `INSERT INTO binding_review
             (workspace_id, revision, review_id, sequence, policy_version, snapshot, created_at, is_current)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(workspace_id, revision) DO UPDATE SET is_current = 1`,
        )
        .run(
          this.#workspaceId,
          snapshot.revision,
          snapshot.reviewId,
          snapshot.sequence,
          snapshot.detectorVersion,
          JSON.stringify(snapshot),
          snapshot.createdAtMs,
        );
      this.#clearKeptPaused();
      this.#prune();
    });
  }

  retire(): void {
    this.#atomically(() => {
      this.#db
        .prepare(
          'UPDATE binding_review SET is_current = 0 WHERE workspace_id = ? AND is_current = 1',
        )
        .run(this.#workspaceId);
      this.#clearKeptPaused();
      this.#prune();
    });
  }

  initializeInventory(establishedWhenNew: boolean): boolean {
    return this.#atomically(() => {
      this.#db
        .prepare(
          `INSERT INTO binding_review_state (workspace_id, inventory_established, updated_at)
           VALUES (?, ?, ?) ON CONFLICT(workspace_id) DO NOTHING`,
        )
        .run(this.#workspaceId, establishedWhenNew ? 1 : 0, this.#now());
      return this.inventoryEstablished();
    });
  }

  inventoryEstablished(): boolean {
    const row = this.#db
      .prepare('SELECT inventory_established FROM binding_review_state WHERE workspace_id = ?')
      .get(this.#workspaceId);
    return row !== undefined && count(row.inventory_established, 'inventory_established') === 1;
  }

  establishInventory(): void {
    this.#atomically(() => {
      this.#ensureState();
      this.#db
        .prepare(
          `UPDATE binding_review_state SET inventory_established = 1, updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(this.#now(), this.#workspaceId);
    });
  }

  keepPaused(revision: string): KeptPaused {
    const atMs = this.#now();
    this.#atomically(() => {
      this.#ensureState();
      this.#db
        .prepare(
          `UPDATE binding_review_state
           SET kept_paused_revision = ?, kept_paused_at = ?, updated_at = ? WHERE workspace_id = ?`,
        )
        .run(revision, atMs, atMs, this.#workspaceId);
    });
    return { revision, atMs };
  }

  keptPaused(): KeptPaused | null {
    const row = this.#db
      .prepare(
        `SELECT kept_paused_revision, kept_paused_at FROM binding_review_state
         WHERE workspace_id = ?`,
      )
      .get(this.#workspaceId);
    if (row === undefined || row.kept_paused_revision === null) return null;
    return {
      revision: text(row.kept_paused_revision, 'kept_paused_revision'),
      atMs: count(row.kept_paused_at, 'kept_paused_at'),
    };
  }

  #ensureState(): void {
    this.#db
      .prepare(
        `INSERT INTO binding_review_state (workspace_id, updated_at) VALUES (?, ?)
         ON CONFLICT(workspace_id) DO NOTHING`,
      )
      .run(this.#workspaceId, this.#now());
  }

  #clearKeptPaused(): void {
    this.#db
      .prepare(
        `UPDATE binding_review_state SET kept_paused_revision = NULL, kept_paused_at = NULL
         WHERE workspace_id = ?`,
      )
      .run(this.#workspaceId);
  }

  #prune(): void {
    this.#db
      .prepare(
        `DELETE FROM binding_review WHERE workspace_id = ? AND is_current = 0 AND revision NOT IN (
           SELECT revision FROM binding_review WHERE workspace_id = ? AND is_current = 0
           ORDER BY sequence DESC, created_at DESC LIMIT ?)`,
      )
      .run(this.#workspaceId, this.#workspaceId, RETAINED_REVIEW_REVISIONS);
  }

  #atomically<T>(body: () => T): T {
    if (this.#db.isTransaction) return body();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
