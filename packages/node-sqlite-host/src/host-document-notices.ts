import {
  type HostDocumentEvent,
  type HostDocumentTarget,
  recordHostDocumentNotice,
} from '@inkeep/openknowledge-local-brain';
import {
  countKeptBlocks,
  getLogger,
  type HostDocumentLocation,
  type MergeNoticeRecorder,
  resolveHostDocumentFile,
} from '@inkeep/openknowledge-server';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';

export type HostDocumentNotices = Pick<MergeNoticeRecorder, 'bothKept' | 'noticeBackup'>;

export interface HostDocumentNoticesOptions extends HostDocumentLocation {
  readonly db: BrainDb;
  readonly brainId: string;
  readonly signal: () => void;
}

const log = getLogger('host-document-notices');

export function createHostDocumentNotices(
  options: HostDocumentNoticesOptions,
): HostDocumentNotices {
  const targetOf = (documentPath: string): HostDocumentTarget => {
    const file = resolveHostDocumentFile(documentPath, options);
    if (file === null) throw new Error(`${documentPath} is not a host-owned document`);
    return { projectId: options.brainId, documentPath, file: file.display };
  };

  const notice = (documentPath: string, event: HostDocumentEvent): void => {
    void options.db
      .transaction((tx) => recordHostDocumentNotice(tx, targetOf(documentPath), event))
      .then(
        () => options.signal(),
        (err: unknown) =>
          log.error(
            { err, documentPath, notice: event },
            'A notice for a host-owned document could not be recorded',
          ),
      );
  };

  return {
    noticeBackup: (documentPath, side, reason, backup) =>
      notice(documentPath, { kind: 'moved_to_backup', side, reason, backup: backup.display }),
    bothKept: (documentPath, kept) =>
      notice(documentPath, { kind: 'both_kept', kept: countKeptBlocks(kept) }),
  };
}
