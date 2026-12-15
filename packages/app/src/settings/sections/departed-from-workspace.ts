import { decodeRefusal } from '@inkeep/openknowledge-core/public-api';
import { BrainActionError } from '@/lib/data/brain-actions';
import type { BrainAction } from '@/lib/data/settings-access';

export type DepartureAction = Extract<BrainAction, 'brains.members.add' | 'brains.audience.update'>;

export function departedFromWorkspace(
  error: unknown,
  action: DepartureAction,
): ReadonlySet<string> {
  if (
    !(error instanceof BrainActionError) ||
    error.action !== action ||
    error.failure.kind !== 'declined'
  )
    return new Set();
  const refusal = decodeRefusal(error.failure.refusal);
  return new Set(refusal.reason === 'members_ineligible' ? refusal.userIds : []);
}
