import type { ListedBrain } from '@inkeep/openknowledge-core/public-api';
import { brainSettingsAccess, offersBrainInvitations } from './settings-access';

export function canShareBrain(brain: ListedBrain): boolean {
  const access = brainSettingsAccess(brain);
  return access.status === 'known' && offersBrainInvitations(access);
}

export function sharesEveryBrain(
  selected: readonly string[],
  brains: readonly ListedBrain[] | undefined,
): boolean {
  if (selected.length === 0) return true;
  if (brains === undefined) return false;
  const shareable = new Set(
    brains
      .filter((brain) => brain.status === 'ready' && canShareBrain(brain))
      .map((brain) => brain.id),
  );
  return selected.every((brainId) => shareable.has(brainId));
}
