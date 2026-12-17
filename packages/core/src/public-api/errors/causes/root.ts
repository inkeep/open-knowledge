import * as z from 'zod';
import { BrainPermissionSchema } from '../../brain-permissions.ts';
import { StillMovingRefusalSchema } from '../../families/still-moving.ts';
import { defineCause } from './define.ts';
import { SKILL_MOVE_FIELDS } from './skill-move-fields.ts';
import { AssetPathSchema, StrandedDocsSchema } from './write-progress.ts';

export const ROOT_CAUSES = {
  INSUFFICIENT_ROLE: defineCause('INSUFFICIENT_ROLE', {
    status: 403,
    retryable: false,
    capability: true,
    summary:
      'Your role does not allow this action. Ask someone who manages access to change your role.',
    data: {
      permission: BrainPermissionSchema.optional().meta({
        description: 'Permission required for this operation.',
      }),
      assetPath: AssetPathSchema.optional(),
      strandedDocs: StrandedDocsSchema.optional(),
    },
    legacyReason: 'insufficient_role',
  }),
  MEMBERSHIP_PENDING: defineCause('MEMBERSHIP_PENDING', {
    status: 503,
    retryable: true,
    capability: true,
    summary: 'A permission change the request depends on is still being applied.',
    legacyReason: 'membership_pending',
  }),
  CONCURRENT_OPERATION: defineCause('CONCURRENT_OPERATION', {
    status: 409,
    retryable: true,
    summary: 'Another change to the same resource is still running.',
    data: {
      retryAfterSeconds: z.number().int().nonnegative().optional().meta({
        description: 'Seconds to wait before retrying. `Retry-After` carries the same value.',
      }),
      stillMoving: StillMovingRefusalSchema.optional(),
      ...SKILL_MOVE_FIELDS,
      concurrencyReason: z.string().optional().meta({
        description:
          'What is still running. The operation’s description lists its values. Treat an unknown value as another running change.',
      }),
    },
    legacyReason: 'busy',
  }),
  IDEMPOTENCY_KEY_REUSED: defineCause('IDEMPOTENCY_KEY_REUSED', {
    status: 409,
    retryable: false,
    summary:
      'The idempotency key was already used for a different request. Check whether the first request took effect before you send a new key.',
    legacyReason: 'idempotency_conflict',
  }),
} as const;
