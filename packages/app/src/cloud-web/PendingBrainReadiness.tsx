import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import { followPendingBrain } from '@/components/launcher/pending-brain-follower';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { readPendingBrains, subscribePendingBrains } from '@/lib/pending-brain-record';
import type { PendingBrainAccess } from './brain-access';
import { accountApiOf } from './shell-data';
import { settingUpPollInterval } from './workspace-home-state';

function usePendingBrains(accountId: string) {
  const read = () => readPendingBrains(accountId);
  return useSyncExternalStore(subscribePendingBrains, read, read);
}

export function PendingBrainReadiness({ access }: { access: PendingBrainAccess }) {
  const { principalId, record, serverRead } = access;
  const { brainId, createdAt } = record;
  const accepted = usePendingBrains(principalId).some(
    (pending) => pending.brainId === brainId && pending.phase === 'accepted',
  );
  const nextRecheckIn = useEffectEvent(() => settingUpPollInterval(serverRead === 'failed'));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const scheduleRecheck = () => {
      timer = setTimeout(() => {
        void recheckBrainAccess().finally(() => {
          if (!stopped) scheduleRecheck();
        });
      }, nextRecheckIn());
    };
    scheduleRecheck();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (!accepted) return;
    void followPendingBrain(accountApiOf(principalId), principalId, {
      brainId,
      createdAt,
    }).then(() => recheckBrainAccess());
  }, [accepted, principalId, brainId, createdAt]);
  return null;
}
