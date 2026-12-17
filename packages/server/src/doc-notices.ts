import type { DocNoticeWire } from '@inkeep/openknowledge-core';
import type { BackupCopy } from './edit-backups.ts';
import type { KeptBlockPair, ReconcileRefusalReason } from './reconciliation.ts';
import type { VisibleHoldCause } from './save-hold.ts';

type BackupNotice = Extract<DocNoticeWire, { kind: 'moved_to_backup' }>;

export type MoveReason = BackupNotice['reason'];

const MOVE_REASON_OF_REFUSAL = {
  'check-failed': 'check_failed',
  'conflict-markers': 'conflict_markers',
  'no-base': 'no_base',
  'too-large': 'too_large',
} as const satisfies Record<ReconcileRefusalReason, MoveReason>;

export function moveReasonOfRefusal(reason: ReconcileRefusalReason): MoveReason {
  return MOVE_REASON_OF_REFUSAL[reason];
}

type MergeSide = BackupNotice['side'];

export interface MergeNoticeRecorder {
  bothKept(documentPath: string, kept: readonly KeptBlockPair[]): void;
  noticeBackup(documentPath: string, side: MergeSide, reason: MoveReason, backup: BackupCopy): void;
  noticeHeld(documentPath: string, cause: VisibleHoldCause): void;
  clearHeld(documentPath: string): void;
}

export interface NoticeFile {
  readonly abs: string;
  readonly display: string;
}
