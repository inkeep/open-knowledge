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
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';

export type HostDocumentNotices = Pick<MergeNoticeRecorder, 'bothKept' | 'noticeBackup'>;

export interface HostDocumentNoticesOptions extends HostDocumentLocation {
  readonly db: ProjectDb;
  readonly brainId: string;
  readonly signal: () => void;
}

const log = getLogger('host-document-notices');

export function createHostDocumentNotices(
  options: HostDocumentNoticesOptions,
): HostDocumentNotices {
  const targetOf = (docName: string): HostDocumentTarget => {
    const file = resolveHostDocumentFile(docName, options);
    if (file === null) throw new Error(`${docName} is not a host-owned document`);
    return { projectId: options.brainId, docName, file: file.display };
  };

  const notice = (docName: string, event: HostDocumentEvent): void => {
    void options.db
      .transaction((tx) => recordHostDocumentNotice(tx, targetOf(docName), event))
      .then(
        () => options.signal(),
        (err: unknown) =>
          log.error(
            { err, docName, notice: event },
            'A notice for a host-owned document could not be recorded',
          ),
      );
  };

  return {
    noticeBackup: (docName, side, reason, backup) =>
      notice(docName, { kind: 'moved_to_backup', side, reason, backup: backup.display }),
    bothKept: (docName, kept) =>
      notice(docName, { kind: 'both_kept', kept: countKeptBlocks(kept) }),
  };
}
