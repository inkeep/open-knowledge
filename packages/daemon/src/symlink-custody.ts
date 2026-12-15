import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { pathFold } from './asset-model.ts';
import { type FileId, fileIdsAsText, optFileId } from './file-id.ts';

export const SYMLINK_DISK_FORMS = ['symlink', 'junction', 'managed-copy'] as const;
export type SymlinkDiskForm = (typeof SYMLINK_DISK_FORMS)[number];
export type SymlinkDiskType = 'dir' | 'file';

export interface SymlinkCustodyRecord {
  readonly relPath: string;
  readonly target: string;
  readonly diskTarget: string;
  readonly diskForm: SymlinkDiskForm;
  readonly diskType: SymlinkDiskType | null;
  readonly fileId: FileId | null;
  readonly seq: number;
}

interface Statement {
  get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
  run(...params: SQLInputValue[]): unknown;
}

const COLUMNS = fileIdsAsText('rel_path, target, disk_target, disk_form, disk_type, inode, seq');

export class SymlinkCustody {
  readonly #prepare: (sql: string) => Statement;

  constructor(prepare: (sql: string) => Statement) {
    this.#prepare = prepare;
  }

  read(workspaceId: string, relPath: string): SymlinkCustodyRecord | null {
    const row = this.#prepare(
      `SELECT ${COLUMNS} FROM symlink_custody WHERE workspace_id = ? AND rel_path_fold = ?`,
    ).get(workspaceId, pathFold(relPath));
    return row === undefined ? null : decode(row);
  }

  list(workspaceId: string): SymlinkCustodyRecord[] {
    return this.#prepare(
      `SELECT ${COLUMNS} FROM symlink_custody WHERE workspace_id = ? ORDER BY rel_path`,
    )
      .all(workspaceId)
      .map(decode);
  }

  record(workspaceId: string, link: SymlinkCustodyRecord): void {
    this.#prepare(
      `INSERT INTO symlink_custody
         (workspace_id, rel_path_fold, rel_path, target, disk_target, disk_form, disk_type, inode, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, rel_path_fold) DO UPDATE SET
         rel_path = excluded.rel_path, target = excluded.target,
         disk_target = excluded.disk_target, disk_form = excluded.disk_form,
         disk_type = excluded.disk_type, inode = excluded.inode, seq = excluded.seq`,
    ).run(
      workspaceId,
      pathFold(link.relPath),
      link.relPath,
      link.target,
      link.diskTarget,
      link.diskForm,
      link.diskType,
      link.fileId,
      link.seq,
    );
  }

  forget(workspaceId: string, relPath: string): void {
    this.#prepare('DELETE FROM symlink_custody WHERE workspace_id = ? AND rel_path_fold = ?').run(
      workspaceId,
      pathFold(relPath),
    );
  }
}

function text(value: SQLOutputValue | undefined): string {
  if (typeof value === 'string') return value;
  throw new TypeError(`symlink custody: expected text, got ${typeof value}`);
}

function diskForm(value: SQLOutputValue | undefined): SymlinkDiskForm {
  const form = SYMLINK_DISK_FORMS.find((known) => known === value);
  if (form === undefined) throw new TypeError(`symlink custody: unknown disk form ${value}`);
  return form;
}

function diskType(value: SQLOutputValue | undefined): SymlinkDiskType | null {
  if (value === null || value === 'dir' || value === 'file') return value;
  throw new TypeError(`symlink custody: unknown disk type ${value}`);
}

function decode(row: Record<string, SQLOutputValue>): SymlinkCustodyRecord {
  return {
    relPath: text(row.rel_path),
    target: text(row.target),
    diskTarget: text(row.disk_target),
    diskForm: diskForm(row.disk_form),
    diskType: diskType(row.disk_type),
    fileId: optFileId(row.inode ?? null),
    seq: Number(row.seq),
  };
}
