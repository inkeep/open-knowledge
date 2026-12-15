import { getLogger } from '@inkeep/openknowledge-server/storage-core';

const log = getLogger('sqlite-storage:doclog');

export const LOG_GAP_EVENT = 'doclog.seq-gap';

export interface LogGap {
  readonly docId: string;
  readonly epoch: string;
  readonly firstMissingSeq: number;
}

export function reportLogGap(
  gap: LogGap,
  source: 'load' | 'base' | 'keyframe' | 'seal' | 'prune' | 'history',
): void {
  log.error(
    {
      event: LOG_GAP_EVENT,
      docId: gap.docId,
      epoch: gap.epoch,
      firstMissingSeq: gap.firstMissingSeq,
      source,
    },
    'document log is missing a seq',
  );
}
