import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { type BranchLock, parseBranchLock } from '../git-coverage/branch-lock.ts';

type UnreadableBranchLockCause =
  | 'read-failed'
  | 'malformed'
  | 'unsupported'
  | 'revision-mismatch'
  | 'missing';

export type StoredBranchLock =
  | { readonly kind: 'none' }
  | { readonly kind: 'lock'; readonly lock: BranchLock; readonly revision: number }
  | {
      readonly kind: 'unreadable';
      readonly revision: number;
      readonly cause: UnreadableBranchLockCause;
    };

class BranchLockStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BranchLockStateError';
  }
}

function count(value: SQLOutputValue | undefined): number | null {
  const number = typeof value === 'bigint' ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function declaredVersion(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || !('policy' in raw)) return undefined;
  const { policy } = raw;
  return typeof policy === 'object' && policy !== null && 'version' in policy
    ? policy.version
    : undefined;
}

function persistedPolicyDiffers(stored: SQLOutputValue | undefined, lock: BranchLock): boolean {
  if (typeof stored !== 'string') return true;
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return true;
  }
  if (typeof raw !== 'object' || raw === null || !('policy' in raw)) return true;
  return !isDeepStrictEqual(raw.policy, JSON.parse(JSON.stringify(lock.policy)));
}

export interface BranchLockSaveOptions {
  readonly newRevision?: boolean;
}

export class BranchLockStore {
  readonly #db: DatabaseSync;
  readonly #workspaceId: string;
  readonly #now: () => number;

  constructor(db: DatabaseSync, workspaceId: string, now: () => number = Date.now) {
    this.#db = db;
    this.#workspaceId = workspaceId;
    this.#now = now;
  }

  coverageRevision(): number {
    const row = this.#db
      .prepare('SELECT coverage_revision FROM binding_safety WHERE workspace_id = ?')
      .get(this.#workspaceId);
    return count(row?.coverage_revision) ?? 0;
  }

  read(): StoredBranchLock {
    const covered = this.coverageRevision();
    const row = this.#db
      .prepare('SELECT policy_json, revision FROM binding_git_policy WHERE workspace_id = ?')
      .get(this.#workspaceId);
    if (row === undefined) {
      return covered > 0
        ? { kind: 'unreadable', revision: covered, cause: 'missing' }
        : { kind: 'none' };
    }
    const revision = count(row.revision) ?? 0;
    const unreadable = (cause: UnreadableBranchLockCause): StoredBranchLock => ({
      kind: 'unreadable',
      revision: Math.max(revision, covered),
      cause,
    });
    if (typeof row.policy_json !== 'string') return unreadable('malformed');
    let raw: unknown;
    try {
      raw = JSON.parse(row.policy_json);
    } catch {
      return unreadable('malformed');
    }
    const lock = parseBranchLock(raw);
    if (lock === null) {
      const version = declaredVersion(raw);
      return unreadable(typeof version === 'number' && version !== 1 ? 'unsupported' : 'malformed');
    }
    if (revision !== covered) return unreadable('revision-mismatch');
    return { kind: 'lock', lock, revision };
  }

  save(lock: BranchLock, options: BranchLockSaveOptions = {}): number {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db
        .prepare('SELECT policy_json, revision FROM binding_git_policy WHERE workspace_id = ?')
        .get(this.#workspaceId);
      const revision = Math.max(count(row?.revision) ?? 0, this.coverageRevision());
      const bump =
        options.newRevision === true ||
        revision === 0 ||
        persistedPolicyDiffers(row?.policy_json, lock);
      const next = bump ? revision + 1 : revision;
      this.#db
        .prepare(
          `INSERT INTO binding_git_policy (workspace_id, policy_json, revision, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             policy_json = excluded.policy_json,
             revision = excluded.revision,
             updated_at = excluded.updated_at`,
        )
        .run(this.#workspaceId, JSON.stringify(lock), next, this.#now());
      const result = this.#db
        .prepare(
          'UPDATE binding_safety SET coverage_revision = ?, updated_at = ? WHERE workspace_id = ?',
        )
        .run(next, this.#now(), this.#workspaceId);
      if (Number(result.changes) !== 1)
        throw new BranchLockStateError('the binding safety record is missing');
      this.#db.exec('COMMIT');
      return next;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
