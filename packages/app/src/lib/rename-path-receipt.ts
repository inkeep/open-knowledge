import {
  normalizeMoveReceipt,
  RenamePathSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { z } from 'zod';

const MoveReasonSchema = z.string().min(1);

const MoveReceiptSchema = RenamePathSuccessSchema.extend({
  skippedDocs: z.array(
    z
      .object({
        docName: z.string().min(1),
        reason: MoveReasonSchema,
      })
      .loose(),
  ),
  linksNotRewritten: z
    .object({
      reason: MoveReasonSchema,
      detail: z.string().min(1).optional(),
    })
    .loose()
    .nullable(),
});

export type RenamePathReceipt = z.output<typeof MoveReceiptSchema>;

export const RenamePathReceiptSchema = z.preprocess(normalizeMoveReceipt, MoveReceiptSchema);
