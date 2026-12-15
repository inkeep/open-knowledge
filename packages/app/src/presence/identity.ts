import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import type { Identity } from '@inkeep/openknowledge-core/types/identity';
import { getIdentity } from '@inkeep/openknowledge-core/utils/identity';
import { useState } from 'react';

export type { AwarenessUser };

let tabIdentity: Identity | null = null;

function getTabIdentity(): Identity {
  tabIdentity ??= getIdentity();
  return tabIdentity;
}

export function useIdentity(): Identity {
  const [identity] = useState(getTabIdentity);
  return identity;
}
