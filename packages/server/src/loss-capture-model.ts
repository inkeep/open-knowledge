import type { BridgeMergeContentLossWhich } from '@inkeep/openknowledge-core';
import { z } from 'zod';

export const LOSS_CAPTURE_SCHEMA_VERSION = 1;

export const LOSS_EVENT_GUARD_DEFER = 'guard-defer';
export const LOSS_EVENT_DETECTOR_TRIP = 'detector-trip';
export const LOSS_EVENT_BACKSTOP_TRIP = 'backstop-trip';
export const LOSS_EVENT_CHECKPOINT_WRITE = 'checkpoint-write';
export const LOSS_EVENT_PERSISTENCE_HOLD = 'persistence-hold';
export const LOSS_EVENT_REPAIR_REBUILD = 'repair-rebuild';

export const LOSS_EVENT_KINDS = [
  LOSS_EVENT_GUARD_DEFER,
  LOSS_EVENT_DETECTOR_TRIP,
  LOSS_EVENT_BACKSTOP_TRIP,
  LOSS_EVENT_CHECKPOINT_WRITE,
  LOSS_EVENT_PERSISTENCE_HOLD,
  LOSS_EVENT_REPAIR_REBUILD,
] as const;

type LossEventKind = (typeof LOSS_EVENT_KINDS)[number];

export const LossCaptureEventSchema = z.object({
  ts: z.number(),
  schemaVersion: z.number(),
  seq: z.number(),
  event: z.string(),
  documentPath: z.string(),
  writerId: z.string().nullable(),
  site: z.string().optional(),
  direction: z.string().optional(),
  lostLen: z.number().optional(),
  candidateBytes: z.number().optional(),
  digest: z.string().optional(),
  which: z.string().optional(),
  witnessAvailable: z.boolean().optional(),
  connections: z.number().optional(),
});

export type LossCaptureEvent = z.infer<typeof LossCaptureEventSchema>;

export interface LossCaptureEventInput {
  event: LossEventKind;
  documentPath: string;
  writerId: string | null;
  site?: string;
  direction?: string;
  lostLen?: number;
  candidateBytes?: number;
  digest?: string;
  which?: BridgeMergeContentLossWhich;
  witnessAvailable?: boolean;
  connections?: number;
}

export interface LossCaptureSink {
  record(event: LossCaptureEventInput): Promise<void>;
}
