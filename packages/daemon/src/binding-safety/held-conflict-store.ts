import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { CloudGuard, LocalEffect, LocalPresence } from '../review-snapshot.ts';

export type StagedStrategy = 'mine' | 'cloud' | 'both' | 'content';

export interface StagedChoiceRecord {
  readonly conflictId: string;
  readonly docId: string;
  readonly relPath: string;
  readonly conflictRevision: string;
  readonly strategy: StagedStrategy;
  readonly local: LocalPresence;
  readonly cloud: CloudGuard;
  readonly cloudDigest: string | null;
  readonly manualContent: string | null;
  readonly manualDigest: string | null;
  readonly copyPath: string | null;
  readonly copyGuard: CloudGuard | null;
  readonly stagedAtMs: number;
}

export interface CompletionDescriptor {
  readonly docId: string;
  readonly relPath: string;
  readonly strategy: StagedStrategy;
  readonly local: LocalPresence;
  readonly cloud: CloudGuard;
  readonly baselineDigest: string | null;
  readonly operationIds: readonly string[];
}

export type LocalStepPhase =
  | 'pending'
  | 'witnessed'
  | 'landed'
  | 'done'
  | 'refused'
  | 'interrupted';

export interface StepWitness {
  readonly version: string;
  readonly digest: string | null;
  readonly readAtMs: number;
}

export type LocalStep =
  | {
      readonly kind: 'effect';
      readonly reviewId: string;
      readonly stepId: string;
      readonly position: number;
      readonly conflictId: string;
      readonly effect: LocalEffect;
      readonly phase: LocalStepPhase;
      readonly witness: StepWitness | null;
      readonly reason: string | null;
    }
  | {
      readonly kind: 'complete';
      readonly reviewId: string;
      readonly stepId: string;
      readonly position: number;
      readonly conflictId: string;
      readonly completion: CompletionDescriptor;
      readonly phase: LocalStepPhase;
      readonly witness: StepWitness | null;
      readonly reason: string | null;
    };

export type LocalStepInput =
  | { readonly kind: 'effect'; readonly conflictId: string; readonly effect: LocalEffect }
  | {
      readonly kind: 'complete';
      readonly conflictId: string;
      readonly completion: CompletionDescriptor;
    };

class HeldConflictStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HeldConflictStoreError';
  }
}

const STRATEGIES: readonly StagedStrategy[] = ['mine', 'cloud', 'both', 'content'];
const PHASES: readonly LocalStepPhase[] = [
  'pending',
  'witnessed',
  'landed',
  'done',
  'refused',
  'interrupted',
];

function text(value: SQLOutputValue | undefined, column: string): string {
  if (typeof value !== 'string' || value === '')
    throw new HeldConflictStoreError(`held conflict column ${column} is not text`);
  return value;
}

function optionalText(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function count(value: SQLOutputValue | undefined, column: string): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0)
    throw new HeldConflictStoreError(`held conflict column ${column} is not a count`);
  return number;
}

function oneOf<T extends string>(value: SQLOutputValue | undefined, options: readonly T[]): T {
  const match = options.find((option) => option === value);
  if (match === undefined)
    throw new HeldConflictStoreError(`held conflict value ${String(value)} is not recognized`);
  return match;
}

function json<T>(value: SQLOutputValue | undefined, column: string): T {
  try {
    return JSON.parse(text(value, column)) as T;
  } catch (error) {
    if (error instanceof HeldConflictStoreError) throw error;
    throw new HeldConflictStoreError(`held conflict column ${column} is not JSON`);
  }
}

function optionalJson<T>(value: SQLOutputValue | undefined, column: string): T | null {
  return value === null || value === undefined ? null : json<T>(value, column);
}

export class HeldConflictStore {
  readonly #db: DatabaseSync;
  readonly #workspaceId: string;
  readonly #now: () => number;

  constructor(db: DatabaseSync, workspaceId: string, now: () => number = Date.now) {
    this.#db = db;
    this.#workspaceId = workspaceId;
    this.#now = now;
  }

  stage(choice: Omit<StagedChoiceRecord, 'stagedAtMs'>): StagedChoiceRecord {
    const stagedAtMs = this.#now();
    this.#db
      .prepare(
        `INSERT INTO binding_staged_choice (workspace_id, conflict_id, doc_id, rel_path,
           conflict_revision, strategy, local_presence, cloud_guard, cloud_digest, manual_content,
           manual_digest, copy_path, copy_guard, staged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, conflict_id) DO UPDATE SET
           doc_id = excluded.doc_id, rel_path = excluded.rel_path,
           conflict_revision = excluded.conflict_revision, strategy = excluded.strategy,
           local_presence = excluded.local_presence, cloud_guard = excluded.cloud_guard,
           cloud_digest = excluded.cloud_digest, manual_content = excluded.manual_content,
           manual_digest = excluded.manual_digest, copy_path = excluded.copy_path,
           copy_guard = excluded.copy_guard, staged_at = excluded.staged_at`,
      )
      .run(
        this.#workspaceId,
        choice.conflictId,
        choice.docId,
        choice.relPath,
        choice.conflictRevision,
        choice.strategy,
        JSON.stringify(choice.local),
        JSON.stringify(choice.cloud),
        choice.cloudDigest,
        choice.manualContent,
        choice.manualDigest,
        choice.copyPath,
        choice.copyGuard === null ? null : JSON.stringify(choice.copyGuard),
        stagedAtMs,
      );
    return { ...choice, stagedAtMs };
  }

  unstage(conflictId: string): boolean {
    const result = this.#db
      .prepare('DELETE FROM binding_staged_choice WHERE workspace_id = ? AND conflict_id = ?')
      .run(this.#workspaceId, conflictId);
    return Number(result.changes) > 0;
  }

  staged(): StagedChoiceRecord[] {
    return this.#db
      .prepare(
        'SELECT * FROM binding_staged_choice WHERE workspace_id = ? ORDER BY conflict_id ASC',
      )
      .all(this.#workspaceId)
      .map((row) => ({
        conflictId: text(row.conflict_id, 'conflict_id'),
        docId: text(row.doc_id, 'doc_id'),
        relPath: text(row.rel_path, 'rel_path'),
        conflictRevision: text(row.conflict_revision, 'conflict_revision'),
        strategy: oneOf(row.strategy, STRATEGIES),
        local: json<LocalPresence>(row.local_presence, 'local_presence'),
        cloud: json<CloudGuard>(row.cloud_guard, 'cloud_guard'),
        cloudDigest: optionalText(row.cloud_digest),
        manualContent: optionalText(row.manual_content),
        manualDigest: optionalText(row.manual_digest),
        copyPath: optionalText(row.copy_path),
        copyGuard: optionalJson<CloudGuard>(row.copy_guard, 'copy_guard'),
        stagedAtMs: count(row.staged_at, 'staged_at'),
      }));
  }

  stagedCount(): number {
    const row = this.#db
      .prepare('SELECT COUNT(*) AS n FROM binding_staged_choice WHERE workspace_id = ?')
      .get(this.#workspaceId);
    return count(row?.n, 'n');
  }

  recordSteps(reviewId: string, steps: readonly LocalStepInput[]): void {
    const now = this.#now();
    this.#transaction(() => {
      this.#db
        .prepare('DELETE FROM binding_local_step WHERE workspace_id = ? AND review_id = ?')
        .run(this.#workspaceId, reviewId);
      const insert = this.#db.prepare(
        `INSERT INTO binding_local_step (workspace_id, review_id, step_id, position, conflict_id,
           kind, descriptor, phase, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      );
      for (const [position, step] of steps.entries())
        insert.run(
          this.#workspaceId,
          reviewId,
          step.kind === 'effect' ? step.effect.effectId : `complete:${step.conflictId}`,
          position,
          step.conflictId,
          step.kind,
          JSON.stringify(step.kind === 'effect' ? step.effect : step.completion),
          now,
        );
    });
  }

  recoverableReviewIds(): ReadonlySet<string> {
    return new Set(
      this.#db
        .prepare(`SELECT DISTINCT review_id FROM binding_local_step
      WHERE workspace_id = ? AND (phase IN ('pending', 'witnessed', 'landed') OR (kind = 'complete' AND phase = 'interrupted'))`)
        .all(this.#workspaceId)
        .map((row) => text(row.review_id, 'review_id')),
    );
  }

  steps(reviewId?: string): LocalStep[] {
    const rows =
      reviewId === undefined
        ? this.#db
            .prepare(
              'SELECT * FROM binding_local_step WHERE workspace_id = ? ORDER BY review_id, position',
            )
            .all(this.#workspaceId)
        : this.#db
            .prepare(
              'SELECT * FROM binding_local_step WHERE workspace_id = ? AND review_id = ? ORDER BY position',
            )
            .all(this.#workspaceId, reviewId);
    return rows.map((row) => {
      const base = {
        reviewId: text(row.review_id, 'review_id'),
        stepId: text(row.step_id, 'step_id'),
        position: count(row.position, 'position'),
        conflictId: text(row.conflict_id, 'conflict_id'),
        phase: oneOf(row.phase, PHASES),
        witness: optionalJson<StepWitness>(row.witness, 'witness'),
        reason: optionalText(row.reason),
      };
      return oneOf(row.kind, ['effect', 'complete'] as const) === 'effect'
        ? {
            ...base,
            kind: 'effect' as const,
            effect: json<LocalEffect>(row.descriptor, 'descriptor'),
          }
        : {
            ...base,
            kind: 'complete' as const,
            completion: json<CompletionDescriptor>(row.descriptor, 'descriptor'),
          };
    });
  }

  markPhase(
    reviewId: string,
    stepId: string,
    phase: LocalStepPhase,
    reason: string | null = null,
  ): void {
    this.#db
      .prepare(
        `UPDATE binding_local_step SET phase = ?, reason = ?, updated_at = ?
         WHERE workspace_id = ? AND review_id = ? AND step_id = ?`,
      )
      .run(phase, reason, this.#now(), this.#workspaceId, reviewId, stepId);
  }

  recordWitness(reviewId: string, stepId: string, witness: StepWitness): void {
    this.#db
      .prepare(
        `UPDATE binding_local_step SET phase = 'witnessed', witness = ?, updated_at = ?
         WHERE workspace_id = ? AND review_id = ? AND step_id = ?`,
      )
      .run(JSON.stringify(witness), this.#now(), this.#workspaceId, reviewId, stepId);
  }

  forgetReview(reviewId: string): void {
    this.#db
      .prepare('DELETE FROM binding_local_step WHERE workspace_id = ? AND review_id = ?')
      .run(this.#workspaceId, reviewId);
  }

  #transaction(body: () => void): void {
    if (this.#db.isTransaction) {
      body();
      return;
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      body();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
