import { useSyncExternalStore } from 'react';
import type { WatchedCreation } from '@/components/launcher/creation-watch-state';
import {
  type FailedPendingBrain,
  type PendingBrainPath,
  type PendingBrainRecord,
  readPendingBrains,
  subscribePendingBrains,
} from '@/lib/pending-brain-record';

const NO_RECORDS: readonly PendingBrainRecord[] = [];

export function usePendingBrainRecords(
  accountId: string | undefined,
): readonly PendingBrainRecord[] {
  const read = () => (accountId === undefined ? NO_RECORDS : readPendingBrains(accountId));
  return useSyncExternalStore(subscribePendingBrains, read, read);
}

function isFailed(record: PendingBrainRecord): record is FailedPendingBrain {
  return record.phase === 'failed';
}

export function failedWritingAt(
  records: readonly PendingBrainRecord[],
  { workspaceAlias, alias }: PendingBrainPath,
): FailedPendingBrain | undefined {
  return records
    .filter(isFailed)
    .findLast((record) => record.workspaceAlias === workspaceAlias && record.alias === alias);
}

export function failedWritingOf(
  records: readonly PendingBrainRecord[],
  creation: Pick<WatchedCreation, 'brainId'>,
): FailedPendingBrain | undefined {
  return records.filter(isFailed).find((record) => record.brainId === creation.brainId);
}

export function failedCreationOfWriting(record: FailedPendingBrain): WatchedCreation {
  return {
    brainId: record.brainId,
    workspaceId: record.workspaceId,
    workspaceAlias: record.workspaceAlias,
    name: record.name,
    description: record.description,
    alias: record.alias,
    audience: record.audience,
    phase: 'failed',
  };
}

export function withFailedWriting(
  failed: readonly WatchedCreation[],
  records: readonly PendingBrainRecord[],
  workspaceId: string,
): readonly WatchedCreation[] {
  const unwatched = records
    .filter(isFailed)
    .filter(
      (record) =>
        record.workspaceId === workspaceId &&
        !failed.some((creation) => creation.brainId === record.brainId),
    )
    .map(failedCreationOfWriting);
  return unwatched.length === 0 ? failed : [...failed, ...unwatched];
}
