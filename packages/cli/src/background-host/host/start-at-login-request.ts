import { StartAtLoginChoiceSchema, StartAtLoginSchema } from '@inkeep/openknowledge-core/local-api';
import { z } from 'zod';

export const START_AT_LOGIN_REQUEST = 'start-at-login';

export const StartAtLoginRequestSchema = z.strictObject({
  chosen: StartAtLoginChoiceSchema.optional(),
});

export const StartAtLoginReplySchema = z.discriminatedUnion('kind', [
  StartAtLoginSchema.extend({ kind: z.literal('answer') }),
  z.object({
    kind: z.literal('refused'),
    reason: z.enum(['icon_off', 'system_refused']),
    message: z.string(),
  }),
  z.object({ kind: z.literal('unconfirmed'), message: z.string() }),
]);

export type StartAtLoginReply = z.infer<typeof StartAtLoginReplySchema>;
