import type { ChatAttachmentRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import { z } from 'zod';

export const AttachmentSourceRequestSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  path: z.string(),
  destination: z.string(),
  copyPollMs: z.number().int().positive(),
});

export type AttachmentSourceRequest = z.infer<typeof AttachmentSourceRequestSchema>;

export const AttachmentSourceCommandSchema = z.union([
  AttachmentSourceRequestSchema,
  z.strictObject({ stop: z.literal(true) }),
]);

export type AttachmentSourceCommand = z.infer<typeof AttachmentSourceCommandSchema>;

const REFUSAL_REASONS = {
  'invalid-request': 'invalid-request',
  cancelled: 'cancelled',
  'storage-failed': 'storage-failed',
  'unsafe-path': 'unsafe-path',
  'not-allowed': 'not-allowed',
  unreadable: 'unreadable',
  unresponsive: 'unresponsive',
  protected: 'protected',
} as const satisfies { readonly [Reason in ChatAttachmentRefusal]: Reason };

const id = z.number().int().nonnegative();
const reason = z.enum(REFUSAL_REASONS);
const digest = z.strictObject({ hash: z.string(), size: z.number().int().nonnegative() });

export const AttachmentSourceMessageSchema = z.union([
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ id, phase: z.enum(['copy', 'verify']) }),
  z.strictObject({ id, moved: z.literal(true) }),
  z.strictObject({ id, unbound: z.literal(true) }),
  z.strictObject({ id, settled: z.literal(true) }),
  z.strictObject({ id, unmarked: z.string() }),
  z.strictObject({ id, ok: z.literal(true), original: digest, copied: digest }),
  z.strictObject({
    id,
    ok: z.literal(false),
    refusal: z.union([
      z.strictObject({ reason, cause: z.string(), code: z.string().optional() }),
      z.strictObject({ reason, code: z.string() }),
    ]),
  }),
  z.strictObject({
    id,
    ok: z.literal(false),
    failure: z.strictObject({ message: z.string(), code: z.string().optional() }),
  }),
  z.strictObject({ id, released: z.literal(true), code: z.string().optional() }),
]);

export type AttachmentSourceMessage = z.infer<typeof AttachmentSourceMessageSchema>;
