import { z } from 'zod';
import { BrainIdSchema } from './brain-server.ts';

export const LOCATE_BRAIN_REQUEST = 'locate-project';

export const LocateBrainRequestSchema = z.strictObject({
  projectId: BrainIdSchema,
});
export type LocateBrainRequest = z.infer<typeof LocateBrainRequestSchema>;

const LocateBrainReplySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('folder'), folder: z.string().min(1) }),
  z.object({ kind: z.literal('not-found') }),
  z.object({ kind: z.literal('unreadable') }),
]);
export type LocateBrainReply = z.infer<typeof LocateBrainReplySchema>;

export function readLocateBrainReply(value: unknown): LocateBrainReply {
  return LocateBrainReplySchema.parse(value);
}
