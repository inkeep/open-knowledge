import { brainKey, type DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useEffectEvent, useLayoutEffect } from 'react';
import { useDocumentContext } from '@/editor/DocumentContext';
import { holdShownLocalBrainServer } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import { followLocalBrainServer } from './follow-local-brain-server';
import type { LocalBrainReopen } from './use-local-brain-open';

export function FollowLocalBrainServer({
  brainId,
  server,
  reopening,
}: {
  brainId: DeviceBrainId;
  server: string;
  reopening: LocalBrainReopen;
}) {
  const { collaborationSession, providerPool } = useDocumentContext();
  const reopen = useEffectEvent(() => reopening.reopen());
  const moveTo = useEffectEvent((next: string) => reopening.moveTo(next));
  const fail = useEffectEvent((failure: Parameters<LocalBrainReopen['fail']>[0]) =>
    reopening.fail(failure),
  );

  useLayoutEffect(() => {
    if (collaborationSession === null || providerPool === null) return;
    return followLocalBrainServer(collaborationSession, providerPool, {
      server,
      reopen: () => reopen(),
      holdRequests: holdShownLocalBrainServer,
      readAgain: () =>
        void readAgain(queryClient, {
          queryKey: [DEVICE_ROOT, brainKey({ host: 'device', brainId })],
        }),
      moveTo: (next) => moveTo(next),
      fail: (failure) => fail(failure),
    });
  }, [brainId, collaborationSession, providerPool, server]);

  return null;
}
