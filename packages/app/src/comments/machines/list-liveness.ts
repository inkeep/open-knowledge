import { useEffect, useState } from 'react';
import type { SystemChannelState } from '@/lib/system-channel-liveness';
import { trackCommentsTransitions } from './transition-telemetry';

export type CommentsListLiveness = 'live' | 'paused' | 'unconfirmed';

export interface CommentsListLivenessInputs {
  readonly channel: SystemChannelState;
  readonly confirmed: boolean;
}

export function deriveCommentsListLiveness({
  channel,
  confirmed,
}: CommentsListLivenessInputs): CommentsListLiveness {
  switch (channel) {
    case 'down':
      return 'paused';
    case 'live':
      return confirmed ? 'live' : 'unconfirmed';
    case 'unbound':
      return 'unconfirmed';
  }
}

export function useReportedCommentsListLiveness(liveness: CommentsListLiveness): void {
  const [tracker] = useState(() =>
    trackCommentsTransitions<CommentsListLiveness, 'derived'>('list_liveness'),
  );
  useEffect(() => {
    tracker.enter(liveness, 'derived');
  }, [tracker, liveness]);
}
