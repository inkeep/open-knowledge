import {
  type BrainIdentity,
  brainKey,
  type CloudPlaceRef,
  homeKey,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { SignedInAccount } from '../endpoint-client/account-read.ts';
import type { AgentBrainIdentity } from './agent-brain.ts';

export interface HomeAgentWindowBrain {
  readonly identity: Extract<AgentBrainIdentity, { readonly kind: 'home' }>;
  readonly name: string;
  readonly folder: null;
  readonly cloudOrigin: string | undefined;
}

function mayOpenCloudHome(place: CloudPlaceRef, account: SignedInAccount): boolean {
  if (account.status === 'unknown') return true;
  return (
    account.status === 'signed-in' &&
    account.cloudOrigin === place.account.server &&
    account.accountId === place.account.accountId
  );
}

export function homeAgentWindowBrain(
  view: WindowView | undefined,
  account: SignedInAccount,
): HomeAgentWindowBrain | null {
  if (view?.kind !== 'home') return null;
  const { place } = view;
  if (place.host === 'cloud' && !mayOpenCloudHome(place, account)) return null;
  return {
    identity: { kind: 'home', place },
    name: view.name ?? '',
    folder: null,
    cloudOrigin: place.host === 'cloud' ? place.account.server : undefined,
  };
}

export function brainWindowAgentOwner(
  shown: { readonly brain: BrainIdentity } | null,
  view: WindowView | undefined,
): string | null {
  if (shown !== null) return brainKey(shown.brain);
  return view?.kind === 'home' ? homeKey(view.place) : null;
}
