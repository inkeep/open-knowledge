import { trace } from '@opentelemetry/api';

const TRACER_NAME = 'openknowledge-app';

export type PublishMachineName = 'attempt' | 'page_read';

export interface PublishTransition {
  readonly machine: PublishMachineName;
  readonly trigger: string;
  readonly from: string;
  readonly to: string;
  readonly reason: string | null;
  readonly snapshotId: string | null;
  readonly durationMs: number;
}

export function recordPublishTransition(transition: PublishTransition): void {
  const { machine, reason, snapshotId, ...rest } = transition;
  try {
    trace
      .getTracer(TRACER_NAME)
      .startSpan(`ok.publish.${machine}.transition`, {
        attributes: {
          ...rest,
          ...(reason === null ? {} : { reason }),
          ...(snapshotId === null ? {} : { snapshotId }),
        },
      })
      .end();
  } catch (err) {
    console.warn('[publish-telemetry] span emit failed:', err instanceof Error ? err : String(err));
  }
}
