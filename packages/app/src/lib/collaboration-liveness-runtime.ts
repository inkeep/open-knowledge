import {
  CollaborationLiveness,
  LIVENESS_TICK_MS,
} from '@inkeep/openknowledge-core/collaboration-liveness';
import { WorkerIntervalTicker } from '@/editor/interval-ticker';

let liveness: CollaborationLiveness | undefined;

export function getCollaborationLiveness(): CollaborationLiveness {
  liveness ??= new CollaborationLiveness(new WorkerIntervalTicker(LIVENESS_TICK_MS), {
    onUnansweredPing: () =>
      console.warn(JSON.stringify({ event: 'ok-collab-liveness-ping-refused' })),
  });
  return liveness;
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    liveness?.setMode(null);
    liveness = undefined;
  });
}
