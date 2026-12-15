import { z } from 'zod';

export type CallOutcome = 'answered' | 'lost';
export type CallAdmission = (outcome: CallOutcome) => void;

export const HOLD_REQUEST = 'hold';

export const HoldRequestSchema = z.strictObject({});

export const HOLD_KINDS = ['app', 'icon', 'call', 'upload', 'folder-edit', 'sync'] as const;

export type HoldKind = (typeof HOLD_KINDS)[number];

export const ProcessHoldsSchema = z.array(
  z.strictObject({ kind: z.enum(HOLD_KINDS), count: z.number().int().positive() }),
);

export type ProcessHolds = z.infer<typeof ProcessHoldsSchema>;

export const ProcessLifetimeSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('serving'), waitEndsInMs: z.number().int().nonnegative() }),
  z.strictObject({ state: z.literal('ending'), reason: z.string() }),
]);

export type ProcessLifetime = z.infer<typeof ProcessLifetimeSchema>;
