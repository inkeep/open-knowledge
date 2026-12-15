import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { useEffect, useState } from 'react';
import { LazyOverlay } from '@/components/LazySurface';
import { useShownBrain } from '@/lib/brain-scope';
import { sessionItem } from '@/lib/browser-storage/web-storage';
import { isConvertStageTerminal } from '@/lib/cloud-convert';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import type { AddToCloudBridge } from './AddToCloudDialog';
import { LazyAddToCloudDialog } from './LazyAddToCloudDialog';
import {
  getMoveFailureArrival,
  type MoveFailureArrival,
  subscribeMoveFailureArrival,
} from './move-failure-arrival';

const closedMove = sessionItem('ok-move-to-cloud-closed-attempt', {
  per: 'app',
  because:
    'one move spans the local brain, the moving-to-cloud page and the cloud brain it creates, so no single brain or account owns whether the window closed it',
});

interface ShownMove {
  readonly found: CloudConvertStatus;
  readonly open: boolean;
}

export function AddToCloudArrival({ bridge }: { bridge: AddToCloudBridge }) {
  const shown = useShownBrain();
  const showsLocalBrain = shown?.kind === 'local';
  const shownCloudBrain = shown?.kind === 'cloud' ? shown.brain.brainId : null;
  const [move, setMove] = useState<ShownMove | null>(null);

  useEffect(() => {
    if (showsLocalBrain) return;
    let cancelled = false;
    const findMove = (registered: MoveFailureArrival | null) => {
      bridge.cloud
        .convertStatus()
        .then((status) => {
          if (cancelled || status === null || status.attemptId === closedMove.read()) return;
          const source = getMoveFailureArrival();
          const matchesSource =
            source !== null &&
            source.attemptId === status.attemptId &&
            source.projectUrl === status.projectUrl;
          if (registered !== null && (registered !== source || !matchesSource)) return;
          const moved = status.projectUrl ? parseCloudBrainUrl(status.projectUrl) : null;
          const landed = shownCloudBrain !== null && moved?.projectId === shownCloudBrain;
          const failedOnSource = status.stage === 'failed' && matchesSource;
          if (
            isConvertStageTerminal(status.stage) &&
            !failedOnSource &&
            (registered !== null || !landed)
          ) {
            return;
          }
          setMove((current) =>
            current?.found.attemptId === status.attemptId ? current : { found: status, open: true },
          );
        })
        .catch((error: unknown) => {
          console.warn('[AddToCloudArrival] convertStatus failed:', error);
        });
    };
    const unsubscribe = subscribeMoveFailureArrival((arrival) => {
      if (arrival !== null) findMove(arrival);
    });
    findMove(null);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [bridge, showsLocalBrain, shownCloudBrain]);

  const open = move?.open === true;
  const setOpen = (next: boolean) => {
    if (!next && move !== null) closedMove.write(move.found.attemptId);
    setMove((current) => current && { ...current, open: next });
  };

  return (
    <LazyOverlay open={open} onDismiss={() => setOpen(false)}>
      <LazyAddToCloudDialog
        open={open}
        onOpenChange={setOpen}
        bridge={bridge}
        runFound={move?.found ?? null}
      />
    </LazyOverlay>
  );
}
