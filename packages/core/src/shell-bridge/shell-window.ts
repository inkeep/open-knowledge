import * as z from 'zod';
import { LocalEndpointReplySchema } from '../background-host/control/local-endpoint.ts';
import {
  BrainRefSchema,
  CloudBrainIdentitySchema,
  CloudPlaceRefSchema,
  CloudServerSchema,
  PlaceRefSchema,
} from '../names/schemas.ts';

export const WindowViewSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('home'),
    place: PlaceRefSchema,
    name: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('brain'),
    brain: BrainRefSchema,
    name: z.string().nullable(),
    path: z.string().optional(),
    currentPath: z.string().optional(),
  }),
  z.strictObject({ kind: z.literal('signed-out-cloud-brain'), brain: CloudBrainIdentitySchema }),
  z.strictObject({
    kind: z.literal('other'),
    place: PlaceRefSchema.nullable(),
    waitsForBrain: z.strictObject({ server: CloudServerSchema, path: z.string() }).optional(),
    showsBrainAt: z.strictObject({ server: CloudServerSchema, path: z.string() }).optional(),
    settings: z.literal(true).optional(),
  }),
]);
export type WindowView = z.output<typeof WindowViewSchema>;

export const WindowReportSchema = z.strictObject({
  view: WindowViewSchema,
  toasts: CloudPlaceRefSchema.nullable(),
  settled: z.number().int().nonnegative().optional(),
  page: z.string().min(1).max(64).optional(),
});
export type WindowReport = z.output<typeof WindowReportSchema>;

export const LocalEndpointAddressSchema = LocalEndpointReplySchema.pick({
  origin: true,
  capability: true,
  offersStartAtLogin: true,
}).extend({ fingerprint256: z.never().optional() });
export type LocalEndpointAddress = z.output<typeof LocalEndpointAddressSchema>;

export const LocalEndpointReadSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('none-yet') }),
  z.object({ state: z.literal('available'), endpoint: LocalEndpointAddressSchema }),
  z.object({ state: z.literal('unavailable') }),
]);
export type LocalEndpointRead = z.output<typeof LocalEndpointReadSchema>;

export interface LocalEndpointSource {
  current(): LocalEndpointRead;
  subscribe(listener: () => void): () => void;
}

export const ShellWindowRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('report'), ...WindowReportSchema.shape }),
  z.strictObject({ kind: z.literal('local-endpoint') }),
]);
export type ShellWindowRequest = z.output<typeof ShellWindowRequestSchema>;
export type ShellWindowRequestInput = z.input<typeof ShellWindowRequestSchema>;

export const ShellWindowResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('report'), result: z.null() }),
  z.object({ kind: z.literal('local-endpoint'), result: LocalEndpointReadSchema }),
]);
export type ShellWindowResult = z.output<typeof ShellWindowResultSchema>;
