import * as z from 'zod';
import { type BrainActionPermission, BrainPermissionSchema } from './brain-permissions.ts';
import { BrainRefusalReasonsSchema } from './capabilities.ts';
import { problemTypeField } from './errors/problem-type-field.ts';

export const BrainAuthorizationRefusalSchema = z
  .strictObject({
    ...problemTypeField,
    reason: z.enum(['credential', 'permission', 'superseded', 'stale']).meta({
      description:
        '`credential`: no valid credential. `permission`: you lack the needed permission. `superseded`: your access changed during the request. `stale`: your access could not be confirmed. Check `retryable`, and your access, before retrying a change.',
    }),
    permission: BrainPermissionSchema.optional().meta({
      description: 'Permission required for this operation.',
    }),
    retryable: z.boolean().meta({
      description: 'Whether sending the same request again can succeed.',
    }),
    reasons: BrainRefusalReasonsSchema.optional(),
  })
  .meta({
    id: 'BrainAuthorizationRefusal',
    description: 'Why the access check failed and whether you can retry.',
  });

export type BrainAuthorizationRefusalReason = z.infer<
  typeof BrainAuthorizationRefusalSchema
>['reason'];

export function brainPermissionRefusal(refused: {
  readonly permission?: BrainActionPermission;
  readonly reasons: readonly string[];
}): z.output<typeof BrainAuthorizationRefusalSchema> {
  return {
    reason: 'permission',
    ...(refused.permission === undefined ? {} : { permission: refused.permission }),
    retryable: false,
    ...(refused.reasons.length === 0 ? {} : { reasons: [...refused.reasons] }),
  };
}
