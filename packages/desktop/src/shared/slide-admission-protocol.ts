import { SlidePreviewDiagnosticSchema } from '@inkeep/openknowledge-core/slides-preview';
import { z } from 'zod';

export interface SlideAdmissionRequest {
  readonly id: number;
  readonly content: string;
  readonly references: readonly string[];
}

const id = z.number().int().nonnegative();

export const SlideAdmissionResponseSchema = z.union([
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ id, ok: z.literal(true) }),
  z.strictObject({
    id,
    ok: z.literal(false),
    diagnostic: SlidePreviewDiagnosticSchema,
    retryable: z.boolean(),
  }),
  z.strictObject({
    id,
    ok: z.literal(false),
    message: z.string(),
    stack: z.string().optional(),
  }),
]);

export type SlideAdmissionResponse = z.infer<typeof SlideAdmissionResponseSchema>;
