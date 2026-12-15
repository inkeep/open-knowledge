import type { DatabaseSync } from 'node:sqlite';

export class UnackedPushStore {
  readonly #db: DatabaseSync;
  readonly #workspaceId: string;

  constructor(db: DatabaseSync, workspaceId: string) {
    this.#db = db;
    this.#workspaceId = workspaceId;
  }

  note(docId: string): void {
    this.#db
      .prepare(
        `INSERT INTO binding_unacked_push (workspace_id, doc_id) VALUES (?, ?)
         ON CONFLICT(workspace_id, doc_id) DO NOTHING`,
      )
      .run(this.#workspaceId, docId);
  }

  acknowledge(docId: string): void {
    this.#db
      .prepare('DELETE FROM binding_unacked_push WHERE workspace_id = ? AND doc_id = ?')
      .run(this.#workspaceId, docId);
  }

  unfenced(): string[] {
    return this.#docIds(0);
  }

  fenced(): string[] {
    return this.#docIds(1);
  }

  isUnfenced(docId: string): boolean {
    return (
      this.#db
        .prepare(
          'SELECT 1 AS hit FROM binding_unacked_push WHERE workspace_id = ? AND doc_id = ? AND fenced = 0',
        )
        .get(this.#workspaceId, docId) !== undefined
    );
  }

  isFenced(docId: string): boolean {
    return (
      this.#db
        .prepare(
          'SELECT 1 AS hit FROM binding_unacked_push WHERE workspace_id = ? AND doc_id = ? AND fenced = 1',
        )
        .get(this.#workspaceId, docId) !== undefined
    );
  }

  fence(docId: string): void {
    this.#db
      .prepare('UPDATE binding_unacked_push SET fenced = 1 WHERE workspace_id = ? AND doc_id = ?')
      .run(this.#workspaceId, docId);
  }

  #docIds(fenced: 0 | 1): string[] {
    return this.#db
      .prepare(
        'SELECT doc_id FROM binding_unacked_push WHERE workspace_id = ? AND fenced = ? ORDER BY doc_id',
      )
      .all(this.#workspaceId, fenced)
      .flatMap((row) => (typeof row.doc_id === 'string' ? [row.doc_id] : []));
  }
}
