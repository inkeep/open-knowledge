import {
  getMeter,
  incrementLedgerAppendError,
  onTelemetryShutdown,
  recordLedgerAppendLagMs,
  type StagedMeasurementReason,
  withSpan,
} from '@inkeep/openknowledge-server/storage-runtime';
import { type AppendResult, SegmentRefusedError } from './append.ts';

export type AppendPath = 'socket' | 'agent' | 'residual';

const SPAN_NAME = 'persistence.cloud.append';
const LAG_HISTOGRAM_NAME = 'ok.cloud.durability_lag_ms';

export function appendSpanAttributes(path: AppendPath): {
  'persistence.cloud.append.path': AppendPath;
} {
  return { 'persistence.cloud.append.path': path };
}

function createLagHistogram() {
  return getMeter().createHistogram(LAG_HISTOGRAM_NAME, {
    description:
      'Cloud durable-append lag: the accept-to-commit gap. Bounded labels: path in {socket, agent, residual}.',
    unit: 'ms',
  });
}

let cachedHistogram: ReturnType<typeof createLagHistogram> | null = null;

onTelemetryShutdown(() => {
  cachedHistogram = null;
});

function lagHistogram(): ReturnType<typeof createLagHistogram> {
  cachedHistogram ??= createLagHistogram();
  return cachedHistogram;
}

export type AgentStageReason = 'unmeasured' | StagedMeasurementReason;

export type AgentAppendRoute = 'live' | 'staged' | `staged-${AgentStageReason}`;

export async function instrumentAppend(
  path: AppendPath,
  acceptedAt: number | (() => number),
  run: () => Promise<AppendResult>,
  agentRoute?: AgentAppendRoute,
): Promise<AppendResult> {
  return withSpan(SPAN_NAME, { attributes: appendSpanAttributes(path) }, async (span) => {
    const labelRoute = (): void => {
      if (agentRoute !== undefined) span.setAttribute('persistence.cloud.append.route', agentRoute);
    };
    try {
      const result = await run();
      if (result.rows > 0) {
        labelRoute();
        const accepted = typeof acceptedAt === 'number' ? acceptedAt : acceptedAt();
        const lagMs = Math.max(0, Date.now() - accepted);
        lagHistogram().record(lagMs, { path });
        recordLedgerAppendLagMs(lagMs);
      }
      span.setAttribute('persistence.cloud.append.rows', result.rows);
      return result;
    } catch (err) {
      labelRoute();
      if (!(err instanceof SegmentRefusedError)) incrementLedgerAppendError(path);
      throw err;
    }
  });
}
