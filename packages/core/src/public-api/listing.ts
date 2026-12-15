import * as z from 'zod';
import { readingOwnIdFrom } from './own-id.ts';
import { BrainPageSchema, CloudBrainSchema } from './schemas.ts';

export const BrainListingPageSchema = BrainPageSchema.extend({
  items: z.array(
    readingOwnIdFrom(
      'brainId',
      CloudBrainSchema.extend({
        status: z.string(),
        lastOpenedAt: CloudBrainSchema.shape.lastOpenedAt.optional(),
        createdAt: CloudBrainSchema.shape.createdAt.optional(),
        updatedAt: CloudBrainSchema.shape.updatedAt.optional(),
      }),
    ),
  ),
});

export type ListedBrain = z.output<typeof CloudBrainSchema>;
