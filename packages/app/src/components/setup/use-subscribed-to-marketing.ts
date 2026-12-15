import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { useEffect, useState } from 'react';
import { loadSubscribedToMarketing } from './setup-workspace';

export function useSubscribedToMarketing(api: PublicApiClient, enabled: boolean): boolean {
  const [subscribed, setSubscribed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void loadSubscribedToMarketing(api, controller.signal).then((value) => {
      if (!controller.signal.aborted) setSubscribed(value);
    });
    return () => controller.abort();
  }, [api, enabled]);
  return subscribed;
}
