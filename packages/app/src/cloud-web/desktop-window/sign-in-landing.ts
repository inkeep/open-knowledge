import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import type { CloudBrainIdentity } from './brain-route';

export type SignInLanding =
  | { readonly kind: 'stay' }
  | { readonly kind: 'where-a-new-window-opens' }
  | { readonly kind: 'cloud-brain'; readonly brain: CloudBrainIdentity };

export function signInLanding(
  listedBrains: readonly LocalListedBrain[] | undefined,
  arrival: ThisMacArrival | undefined,
  atCloudBrainByIdentity: boolean,
): SignInLanding {
  if (arrival?.kind === 'folder-needs-sign-in')
    return { kind: 'cloud-brain', brain: arrival.brain };
  if (atCloudBrainByIdentity) return { kind: 'stay' };
  return listedBrains?.length === 0 ? { kind: 'where-a-new-window-opens' } : { kind: 'stay' };
}
