import {
  type DocNoticeRecord,
  DocNoticeRecordSchema,
  docNoticeFromStoredSpelling,
  storedDocNoticeKind,
  storedDocNoticeSpelling,
} from '@inkeep/openknowledge-core';
import { CustodyStore } from '@inkeep/openknowledge-daemon';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { documentPathOfFile } from './document-class.ts';

export const DOCUMENT_NOTICE_ACTOR = 'local-file-sync';
export const KEPT_VERSION_NOTICE_REASON = 'document-version-kept';
export const HOST_DOCUMENT_NOTICE_REASON = 'host-document-version-kept';

export type KeptVersionNotice = Exclude<DocNoticeRecord, { kind: 'save_held' }>;

type BothKeptNotice = Extract<KeptVersionNotice, { kind: 'both_kept' }>;
type BackupNotice = Extract<KeptVersionNotice, { kind: 'moved_to_backup' }>;

export type KeptVersionEvent = {
  readonly kind: 'both_kept';
  readonly kept: BothKeptNotice['kept'];
};

export type HostDocumentEvent =
  | KeptVersionEvent
  | {
      readonly kind: 'moved_to_backup';
      readonly side: BackupNotice['side'];
      readonly reason: BackupNotice['reason'];
      readonly backup: string;
    };

export interface HostDocumentTarget {
  readonly projectId: string;
  readonly documentPath: string;
  readonly file: string;
}

export interface KeptVersionTarget extends HostDocumentTarget {
  readonly docId: string;
}

export function documentNoticeWorkspace(brainId: string): string {
  return `document-notices:${brainId}`;
}

const STORED_PATH = 'docName';

export function keptVersionNoticeOf(row: {
  readonly id: number;
  readonly detail: string | null;
}): KeptVersionNotice | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(row.detail ?? '');
  } catch {
    return undefined;
  }
  if (typeof stored !== 'object' || stored === null) return undefined;
  if (!(STORED_PATH in stored)) return undefined;
  const { [STORED_PATH]: documentPath, ...fields } = stored;
  const parsed = DocNoticeRecordSchema.safeParse(
    docNoticeFromStoredSpelling({ ...fields, documentPath, id: String(row.id) }),
  );
  if (!parsed.success || parsed.data.kind === 'save_held') return undefined;
  return parsed.data;
}

export type KeptVersionNoticeState =
  | { readonly state: 'current' | 'updated'; readonly notice: KeptVersionNotice }
  | { readonly state: 'withdrawn' | 'unreadable' };

interface KeptVersionNoticeRow {
  readonly id: number;
  readonly doc_id: string | null;
  readonly detail: string | null;
}

export function resolveHostDocumentNotice(row: KeptVersionNoticeRow): KeptVersionNoticeState {
  const notice = keptVersionNoticeOf(row);
  if (notice === undefined || row.doc_id !== null) return { state: 'unreadable' };
  return { state: 'current', notice };
}

export function resolveKeptVersionNotice(
  tx: BrainTransaction,
  brainId: string,
  row: KeptVersionNoticeRow,
): KeptVersionNoticeState {
  const notice = keptVersionNoticeOf(row);
  if (notice === undefined || row.doc_id === null) return { state: 'unreadable' };
  const doc = tx.query<{ deleted_at: number | null }>(
    'SELECT deleted_at FROM docs WHERE doc_id = ?',
    [row.doc_id],
  ).rows[0];
  if (doc === undefined || doc.deleted_at !== null) return { state: 'withdrawn' };
  const file = mappedFileOf(tx, brainId, row.doc_id) ?? notice.file;
  if (file === notice.file) return { state: 'current', notice };
  return { state: 'updated', notice: { ...notice, documentPath: documentPathOfFile(file), file } };
}

export function settleKeptVersionNotice(
  tx: BrainTransaction,
  brainId: string,
  row: KeptVersionNoticeRow,
  resolved: KeptVersionNoticeState,
): void {
  const workspaceId = documentNoticeWorkspace(brainId);
  if (resolved.state === 'withdrawn') {
    tx.query('DELETE FROM notice WHERE id = ? AND workspace_id = ?', [row.id, workspaceId]);
  } else if (resolved.state === 'updated') {
    const { documentPath, file } = resolved.notice;
    tx.query('UPDATE notice SET detail = ? WHERE id = ? AND workspace_id = ?', [
      JSON.stringify({ ...JSON.parse(row.detail ?? '{}'), [STORED_PATH]: documentPath, file }),
      row.id,
      workspaceId,
    ]);
  }
}

function mappedFileOf(tx: BrainTransaction, brainId: string, docId: string): string | undefined {
  const binding = tx.query<{ binding_id: string; generation: string; binding_epoch: number }>(
    "SELECT binding_id, generation, binding_epoch FROM local_projection_bindings WHERE brain_id = ? AND state = 'active'",
    [brainId],
  ).rows[0];
  if (binding === undefined) return undefined;
  return CustodyStore.fromTransaction(tx).readMapping({
    workspaceId: `${binding.binding_id}:${binding.generation}:${binding.binding_epoch}`,
    docId,
  })?.relPath;
}

interface NoticeSlot {
  readonly reason: string;
  readonly docId: string | null;
  readonly row: { readonly id: number; readonly detail: string | null } | undefined;
}

export function recordKeptVersionNotice(
  tx: BrainTransaction,
  target: KeptVersionTarget,
  event: KeptVersionEvent,
  at: string = new Date().toISOString(),
): void {
  const row = tx.query<{ id: number; detail: string | null }>(
    'SELECT id, detail FROM notice WHERE workspace_id = ? AND actor = ? AND reason = ? AND doc_id = ?',
    [
      documentNoticeWorkspace(target.projectId),
      DOCUMENT_NOTICE_ACTOR,
      KEPT_VERSION_NOTICE_REASON,
      target.docId,
    ],
  ).rows[0];
  writeNotice(
    tx,
    target,
    { reason: KEPT_VERSION_NOTICE_REASON, docId: target.docId, row },
    event,
    at,
  );
}

export function recordHostDocumentNotice(
  tx: BrainTransaction,
  target: HostDocumentTarget,
  event: HostDocumentEvent,
  at: string = new Date().toISOString(),
): void {
  const row = tx.query<{ id: number; detail: string | null }>(
    'SELECT id, detail FROM notice WHERE workspace_id = ? AND actor = ? AND reason = ? AND doc_id IS NULL AND json_extract(detail, ?) = ? AND (json_extract(detail, ?) = ?) = ?',
    [
      documentNoticeWorkspace(target.projectId),
      DOCUMENT_NOTICE_ACTOR,
      HOST_DOCUMENT_NOTICE_REASON,
      '$.docName',
      target.documentPath,
      '$.kind',
      storedDocNoticeKind('moved_to_backup'),
      event.kind === 'moved_to_backup' ? 1 : 0,
    ],
  ).rows[0];
  writeNotice(tx, target, { reason: HOST_DOCUMENT_NOTICE_REASON, docId: null, row }, event, at);
}

function writeNotice(
  tx: BrainTransaction,
  target: HostDocumentTarget,
  slot: NoticeSlot,
  event: HostDocumentEvent,
  at: string,
): void {
  const workspaceId = documentNoticeWorkspace(target.projectId);
  const { row } = slot;
  const prior = row === undefined ? undefined : keptVersionNoticeOf(row);
  const detail = JSON.stringify({
    [STORED_PATH]: target.documentPath,
    file: target.file,
    firstAt: prior?.firstAt ?? at,
    lastAt: at,
    events: (prior?.events ?? 0) + 1,
    ...event,
    ...storedDocNoticeSpelling(event),
  });
  if (row === undefined) {
    tx.query(
      'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, ?, ?, ?, ?, NULL)',
      [workspaceId, slot.docId, DOCUMENT_NOTICE_ACTOR, slot.reason, detail],
    );
    return;
  }
  tx.query('UPDATE notice SET detail = ? WHERE id = ? AND workspace_id = ?', [
    detail,
    row.id,
    workspaceId,
  ]);
}
