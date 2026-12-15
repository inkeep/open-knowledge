import { Suspense, useSyncExternalStore } from 'react';
import type { WritingAwaitingMove } from '@/cloud-web/setup-writing-move';
import { useShownBrain } from '@/lib/brain-scope';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import {
  type PendingBrainRecord,
  readPendingBrains,
  subscribePendingBrains,
} from '@/lib/pending-brain-record';

const SetupWritingNoticeBody = lazyWithPreload(() =>
  import('@/cloud-web/SetupWritingNoticeBody').then((m) => ({
    default: m.SetupWritingNoticeBody,
  })),
);

const NO_RECORDS: readonly PendingBrainRecord[] = [];

function carriedHere(record: PendingBrainRecord, brainId: string): record is WritingAwaitingMove {
  return record.phase === 'failed' && record.carriedTo?.brainId === brainId;
}

export function SetupWritingNotice() {
  const shown = useShownBrain();
  const brainId = shown?.kind === 'cloud' ? shown.brain.brainId : null;
  const accountId = shown?.kind === 'cloud' ? shown.brain.account.accountId : null;
  const read = () => (accountId === null ? NO_RECORDS : readPendingBrains(accountId));
  const records = useSyncExternalStore(subscribePendingBrains, read, read);
  const writing =
    brainId === null ? undefined : records.find((record) => carriedHere(record, brainId));
  if (accountId === null || writing === undefined) return null;
  return (
    <Suspense fallback={null}>
      <SetupWritingNoticeBody accountId={accountId} writing={writing} />
    </Suspense>
  );
}
