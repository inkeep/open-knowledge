import { registerBrainScopeReset } from '@/lib/brain-scope';
import type { OutboxRecordLabel, OutboxRecordTrigger } from './machines/outbox-record-machine';
import {
  type CommentsTransitionTracker,
  trackCommentsTransitions,
} from './machines/transition-telemetry';

const recordTrackers = new Map<
  string,
  CommentsTransitionTracker<OutboxRecordLabel, OutboxRecordTrigger>
>();

registerBrainScopeReset(() => {
  recordTrackers.clear();
});

export function reportOutboxRecordTransition(
  operationId: string,
  to: OutboxRecordLabel,
  trigger: OutboxRecordTrigger,
): void {
  let tracker = recordTrackers.get(operationId);
  if (tracker === undefined) {
    tracker = trackCommentsTransitions<OutboxRecordLabel, OutboxRecordTrigger>('outbox_record');
    recordTrackers.set(operationId, tracker);
  }
  tracker.enter(to, trigger);
  if (to === 'listed' || to === 'gone' || to === 'discarded') recordTrackers.delete(operationId);
}
