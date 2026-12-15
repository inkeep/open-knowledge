import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

export const BINDING_SAFETY_SCHEMA_VERSION = 1;

export interface StoredBindingSafety {
  readonly schemaVersion: number;
  readonly bindingId: string;
  readonly serverUrl: string | null;
  readonly principalId: string | null;
  readonly rootPath: string | null;
  readonly rootIdentity: string | null;
  readonly coverageRevision: number;
  readonly generation: number;
  readonly rescanRequired: boolean;
}

export interface StoredSafetyHold {
  readonly kind: string;
  readonly detail: string;
  readonly sinceMs: number;
}

export interface BindingIdentityRecord {
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly principalId: string | null;
}

class BindingSafetyStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingSafetyStateError';
  }
}

function text(value: SQLOutputValue | undefined, column: string): string {
  if (typeof value !== 'string' || value === '')
    throw new BindingSafetyStateError(`binding safety column ${column} is not text`);
  return value;
}

function optionalText(value: SQLOutputValue | undefined, column: string): string | null {
  if (value === null || value === undefined) return null;
  return text(value, column);
}

function integer(value: SQLOutputValue | undefined, column: string): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0)
    throw new BindingSafetyStateError(`binding safety column ${column} is not a count`);
  return number;
}

export class BindingSafetyStore {
  readonly #db: DatabaseSync;
  readonly #workspaceId: string;
  readonly #now: () => number;

  constructor(db: DatabaseSync, workspaceId: string, now: () => number = Date.now) {
    this.#db = db;
    this.#workspaceId = workspaceId;
    this.#now = now;
  }

  read(): StoredBindingSafety | null {
    const row = this.#db
      .prepare(
        `SELECT schema_version, binding_id, server_url, principal_id, root_path, root_identity,
                coverage_revision, generation, rescan_required
         FROM binding_safety WHERE workspace_id = ?`,
      )
      .get(this.#workspaceId);
    if (row === undefined) return null;
    return {
      schemaVersion: integer(row.schema_version, 'schema_version'),
      bindingId: text(row.binding_id, 'binding_id'),
      serverUrl: optionalText(row.server_url, 'server_url'),
      principalId: optionalText(row.principal_id, 'principal_id'),
      rootPath: optionalText(row.root_path, 'root_path'),
      rootIdentity: optionalText(row.root_identity, 'root_identity'),
      coverageRevision: integer(row.coverage_revision, 'coverage_revision'),
      generation: integer(row.generation, 'generation'),
      rescanRequired: integer(row.rescan_required, 'rescan_required') === 1,
    };
  }

  create(identity: BindingIdentityRecord): StoredBindingSafety {
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO binding_safety
           (workspace_id, schema_version, binding_id, server_url, principal_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.#workspaceId,
        BINDING_SAFETY_SCHEMA_VERSION,
        randomUUID(),
        identity.serverUrl,
        identity.principalId,
        now,
        now,
      );
    const created = this.read();
    if (created === null) throw new BindingSafetyStateError('the binding safety record vanished');
    return created;
  }

  holds(): StoredSafetyHold[] {
    return this.#db
      .prepare(
        `SELECT kind, detail, held_since FROM binding_safety_hold WHERE workspace_id = ?
         ORDER BY held_since, kind`,
      )
      .all(this.#workspaceId)
      .map((row) => ({
        kind: text(row.kind, 'kind'),
        detail: typeof row.detail === 'string' ? row.detail : '',
        sinceMs: integer(row.held_since, 'held_since'),
      }));
  }

  writeIdentity(identity: BindingIdentityRecord): void {
    this.#update(
      'server_url = ?, principal_id = COALESCE(principal_id, ?)',
      identity.serverUrl,
      identity.principalId,
    );
  }

  writeRoot(rootPath: string, rootIdentity: string): void {
    this.#update('root_path = ?, root_identity = ?', rootPath, rootIdentity);
  }

  writeGeneration(generation: number): void {
    this.#update('generation = MAX(generation, ?)', generation);
  }

  writeRescanRequired(required: boolean): void {
    this.#update('rescan_required = ?', required ? 1 : 0);
  }

  putHold(kind: string, detail: string, sinceMs: number): void {
    this.#db
      .prepare(
        `INSERT INTO binding_safety_hold (workspace_id, kind, detail, held_since) VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, kind) DO NOTHING`,
      )
      .run(this.#workspaceId, kind, detail, sinceMs);
  }

  reviseHold(kind: string, detail: string, sinceMs: number): void {
    const result = this.#db
      .prepare(
        'UPDATE binding_safety_hold SET detail = ?, held_since = ? WHERE workspace_id = ? AND kind = ?',
      )
      .run(detail, sinceMs, this.#workspaceId, kind);
    if (Number(result.changes) !== 1)
      throw new BindingSafetyStateError('the binding safety hold is missing');
  }

  deleteHold(kind: string): void {
    this.#db
      .prepare('DELETE FROM binding_safety_hold WHERE workspace_id = ? AND kind = ?')
      .run(this.#workspaceId, kind);
  }

  replacementRestorePending(): boolean {
    const row = this.#db
      .prepare('SELECT replacement_restore FROM binding_safety WHERE workspace_id = ?')
      .get(this.#workspaceId);
    return row !== undefined && integer(row.replacement_restore, 'replacement_restore') === 1;
  }

  writeReplacementRestore(pending: boolean): void {
    this.#update('replacement_restore = ?', pending ? 1 : 0);
  }

  replaceRoot(
    rootPath: string,
    rootIdentity: string,
    clearKinds: readonly string[],
    restoreMissing = false,
  ): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.writeRoot(rootPath, rootIdentity);
      if (restoreMissing) this.writeReplacementRestore(true);
      for (const kind of clearKinds) this.deleteHold(kind);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #update(assignments: string, ...values: (string | number | null)[]): void {
    const result = this.#db
      .prepare(`UPDATE binding_safety SET ${assignments}, updated_at = ? WHERE workspace_id = ?`)
      .run(...values, this.#now(), this.#workspaceId);
    if (Number(result.changes) !== 1)
      throw new BindingSafetyStateError('the binding safety record is missing');
  }
}
