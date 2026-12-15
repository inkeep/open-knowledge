import { getCollaborationLiveness } from '@/lib/collaboration-liveness-runtime';
import { AWARENESS_RENEW_INTERVAL_MS, AwarenessHeartbeat } from './awareness-heartbeat';
import { WorkerIntervalTicker } from './interval-ticker';

let singleton: AwarenessHeartbeat | null = null;

export function getAwarenessHeartbeat(): AwarenessHeartbeat {
  if (singleton === null) {
    singleton = new AwarenessHeartbeat(new WorkerIntervalTicker(AWARENESS_RENEW_INTERVAL_MS), {
      shouldRenew: (awareness) => getCollaborationLiveness().shouldRenewAwareness(awareness),
    });
  }
  return singleton;
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    singleton?.stop();
    singleton = null;
  });
}
