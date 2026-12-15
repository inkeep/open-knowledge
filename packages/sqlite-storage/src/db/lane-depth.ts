import { getMeter, onTelemetryShutdown } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb } from './open.ts';

const GAUGE_NAME = 'ok.cloud.db_lane_depth';

type BrainObservableGauge = ReturnType<ReturnType<typeof getMeter>['createObservableGauge']>;

let cachedGauge: BrainObservableGauge | null = null;

onTelemetryShutdown(() => {
  cachedGauge = null;
});

export function registerLaneDepthGauge(db: BrainDb): void {
  if (cachedGauge) return;
  const gauge = getMeter().createObservableGauge(GAUGE_NAME, {
    description:
      'Statements queued on or holding the cloud store write lane at scrape time, including the one in flight. No labels — one process owns one store handle. Zero or one is the healthy steady state; a depth that stays high is the lane-saturation signal, and a depth that stays high while ok.cloud.db_busy_retries is flat points at a leaked hold rather than at contention.',
    unit: '{statement}',
  });
  gauge.addCallback((result) => {
    result.observe(db.laneDepth);
  });
  cachedGauge = gauge;
}

export function __resetLaneDepthGaugeForTests(): void {
  cachedGauge = null;
}
