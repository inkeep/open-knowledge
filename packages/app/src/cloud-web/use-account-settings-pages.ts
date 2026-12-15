import { useSyncExternalStore } from 'react';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { hasAccountSessionEnded, pageAccountId, subscribeAccountSession } from '@/lib/page-account';
import { type AccountPageHost, accountSettingsPages } from './settings-sections';

function signedIn(): boolean {
  return pageAccountId() !== null && !hasAccountSessionEnded();
}

export function accountPageHost(): AccountPageHost {
  return { capabilities: brainCapabilities(), signedIn: signedIn() };
}

export function useAccountPageHost(): AccountPageHost {
  const hasAccount = useSyncExternalStore(subscribeAccountSession, signedIn, signedIn);
  return { capabilities: brainCapabilities(), signedIn: hasAccount };
}

export function useAccountSettingsPages() {
  return accountSettingsPages(useAccountPageHost());
}
