import {
  classifyPublicApiError,
  type PublicApiErrorClassification,
  refusalBlockedOnlyBy,
} from '@inkeep/openknowledge-core/public-api';
import {
  BrainPermissionSchema,
  WORKSPACE_READ_ONLY_REASON,
} from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { t } from '@lingui/core/macro';
import * as z from 'zod';
import { REASON_COPY } from '@/lib/reason-copy';

const PermissionRefusalSchema = z.object({
  permission: BrainPermissionSchema.optional().catch(undefined),
});

const LegacyPermissionRefusalSchema = z.object({ reason: z.literal('permission') });

function refusesPermission(
  failure: Extract<PublicApiErrorClassification, { readonly defined: true }>,
): boolean {
  if (failure.cause === 'INSUFFICIENT_ROLE' || failure.cause === 'WORKSPACE_READ_ONLY') return true;
  return LegacyPermissionRefusalSchema.safeParse(failure.data).success;
}

export function brainRefusalCopy(error: unknown): string | undefined {
  const failure = classifyPublicApiError(error);
  if (!failure.defined || !refusesPermission(failure)) return undefined;
  if (
    (failure.cause === 'WORKSPACE_READ_ONLY' && failure.data.reasons === undefined) ||
    refusalBlockedOnlyBy(failure.data, WORKSPACE_READ_ONLY_REASON)
  )
    return t(REASON_COPY.workspace_read_only());
  const refusal = PermissionRefusalSchema.safeParse(failure.data);
  return t(REASON_COPY.insufficient_role(refusal.success ? refusal.data.permission : undefined));
}
