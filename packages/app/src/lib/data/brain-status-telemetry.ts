import { trace } from '@opentelemetry/api';

const TRACER_NAME = 'openknowledge-app';
const ABSENT = 'absent';

export const BRAIN_STATUS_CHANGE_SPAN = 'ok.cloud.brain_list.status_change';

interface ListedBrain {
  readonly id: string;
  readonly status: string;
}

function recordStatusChange(brainId: string, from: string, to: string): void {
  try {
    trace
      .getTracer(TRACER_NAME)
      .startSpan(BRAIN_STATUS_CHANGE_SPAN, {
        attributes: {
          'ok.brain.id': brainId,
          'ok.brain.status.from': from,
          'ok.brain.status.to': to,
        },
      })
      .end();
  } catch (error) {
    console.warn('[brain-status-telemetry] span emit failed', error);
  }
}

export function noteBrainStatusChanges(
  before: readonly ListedBrain[] | undefined,
  after: readonly ListedBrain[],
): void {
  if (before === undefined) return;
  const earlier = new Map(before.map((brain) => [brain.id, brain.status]));
  const listed = new Set<string>();
  for (const { id: brainId, status } of after) {
    listed.add(brainId);
    const was = earlier.get(brainId) ?? ABSENT;
    if (was !== status) recordStatusChange(brainId, was, status);
  }
  for (const [brainId, status] of earlier)
    if (!listed.has(brainId)) recordStatusChange(brainId, status, ABSENT);
}
