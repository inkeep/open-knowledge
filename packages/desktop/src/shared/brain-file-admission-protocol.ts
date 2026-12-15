import { z } from 'zod';

export const BrainFileAdmissionRequestSchema = z.strictObject({
  brainFolder: z.string(),
  file: z.string(),
});

export type BrainFileAdmissionRequest = z.infer<typeof BrainFileAdmissionRequestSchema>;

export const BrainFileAdmissionReplySchema = z.union([
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ kind: z.literal('ignored'), by: z.enum(['git-rule', 'built-in']) }),
  z.strictObject({ kind: z.literal('not-ignored') }),
  z.strictObject({
    kind: z.literal('undecided'),
    cause: z.strictObject({
      message: z.string(),
      name: z.string().optional(),
      stack: z.string().optional(),
      code: z.string().optional(),
    }),
  }),
]);

export type BrainFileAdmissionReply = z.infer<typeof BrainFileAdmissionReplySchema>;
