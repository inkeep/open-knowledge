import { useLingui } from '@lingui/react/macro';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { HeaderBanner } from '@/components/HeaderBanner';
import { clients } from '@/lib/data/clients/installed-clients';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import { credentialStoreUnavailableText } from '@/lib/platform-labels';
import { windowBridge } from './window-bridge';

const THIS_COMPUTER_ACCOUNT_KEY = [DEVICE_ROOT, 'local-account'] as const;

function thisComputerAccountReadOptions() {
  return queryOptions({
    queryKey: THIS_COMPUTER_ACCOUNT_KEY,
    queryFn: ({ signal }) => {
      const thisComputer = clients().thisComputer;
      if (thisComputer === null) throw new Error('This page has no clients for this computer.');
      return thisComputer.api.account.get(undefined, { signal });
    },
    networkMode: 'always',
  });
}

export function UnsavedSignInBanner() {
  const { t } = useLingui();
  const queries = useQueryClient();
  const account = useQuery(thisComputerAccountReadOptions());
  useEffect(
    () =>
      clients().signals.subscribe((signal) => {
        if (signal === 'account')
          void readAgain(queries, { queryKey: THIS_COMPUTER_ACCOUNT_KEY, refetchType: 'all' });
      }),
    [queries],
  );
  const unsaved = account.data?.kind === 'signed_in' && !account.data.saved;
  const [dismissed, setDismissed] = useState(false);
  if (!unsaved && dismissed) setDismissed(false);
  if (!unsaved || dismissed) return null;
  return (
    <HeaderBanner
      severity="warning"
      testId="unsaved-sign-in-banner"
      onDismiss={() => setDismissed(true)}
    >
      {credentialStoreUnavailableText(windowBridge().platform, t)}
    </HeaderBanner>
  );
}
