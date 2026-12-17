import { accountKey, type CloudAccountRef } from '@inkeep/openknowledge-core/names';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { AccountSettingsRootContext } from '@/lib/account-settings-root';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { clients } from '@/lib/data/clients/installed-clients';
import { personalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { readAgain } from '@/lib/data/read-again';
import { SavedThemesProvider } from '@/lib/saved-themes-client';
import { PersonalAppearance } from '@/settings/root/PersonalAppearance';
import {
  personalSettingsKey,
  personalSettingsReadOptions,
} from '@/settings/root/personal-settings';
import { type PersonalSettingsPlace, SettingsPlaceProvider } from '@/settings/root/settings-root';
import {
  handleShellAccountAnswer,
  shellSettingsWriteHost,
  signedInSessionQueryOptions,
  useSignedInAccount,
} from './shell-data';

function personalPlace(account: CloudAccountRef | null | undefined): PersonalSettingsPlace | null {
  if (account === undefined) return null;
  const client = personalSettingsClient(clients(), account, handleShellAccountAnswer);
  return client === null ? null : { person: account ?? 'device', client };
}

function PersonalSettingsHost({
  account,
  children,
}: {
  readonly account: CloudAccountRef | null | undefined;
  readonly children: ReactNode;
}) {
  const owner = account == null ? account : accountKey(account);
  const [binding, setBinding] = useState(() => ({
    owner,
    place: personalPlace(account),
    generation: 0,
  }));
  if (binding.owner !== owner) {
    setBinding({
      owner,
      place: personalPlace(account),
      generation: binding.owner === undefined ? binding.generation : binding.generation + 1,
    });
  }
  const { place } = binding;
  return (
    <SettingsPlaceProvider key={binding.generation} place={place}>
      <SavedThemesProvider>
        {place === null ? null : <PersonalSettingsReader place={place} />}
        <PersonalAppearance />
        {children}
      </SavedThemesProvider>
    </SettingsPlaceProvider>
  );
}

function PersonalSettingsReader({ place }: { readonly place: PersonalSettingsPlace }) {
  const queries = useQueryClient();
  useQuery(personalSettingsReadOptions(place));
  useEffect(
    () =>
      clients().signals.subscribe((signal) => {
        if (signal !== 'settings' && !(place.client.host === 'desktop' && signal === 'resync'))
          return;
        void readAgain(queries, { queryKey: personalSettingsKey(place), exact: true });
      }),
    [queries, place],
  );
  return null;
}

export function ShellAccountSettings({ children }: { children: ReactNode }) {
  const session = useQuery(signedInSessionQueryOptions());
  const account = useSignedInAccount();
  const ended = useAccountSessionEnded();
  const deactivated = account.data !== undefined && account.data.deactivatedAt !== null;
  const accountId = ended || deactivated ? null : (account.data?.id ?? null);
  const followed =
    accountId === null
      ? null
      : {
          host: shellSettingsWriteHost(accountId),
          scope: { layer: 'account' as const, accountId },
        };
  const person = !ended && session.data?.status === 'signed-in' ? session.data.account : null;
  return (
    <AccountSettingsRootContext value={{ followed }}>
      <PersonalSettingsHost
        account={
          window.okDesktop?.config?.cloudServer === null
            ? null
            : !ended && (session.data === undefined || deactivated)
              ? undefined
              : person
        }
      >
        {children}
      </PersonalSettingsHost>
    </AccountSettingsRootContext>
  );
}
