import { useLingui } from '@lingui/react/macro';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { createContext, type ReactNode, use, useEffect, useEffectEvent } from 'react';
import { useAccountSettingsRoot } from '@/lib/account-settings-root';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { settingsPageOpener } from '@/lib/data/settings-write-notice';
import { useOptionalSavedThemeEditor } from '@/lib/saved-themes-client';
import { AboutUpdatesSection } from '@/settings/sections/AboutUpdatesSection';
import { AccountAgentConnectionsSection } from '@/settings/sections/AccountAgentConnectionsSection';
import { AccountDeletionSection } from '@/settings/sections/AccountDeletionSection';
import { AccountDiagnosticsSection } from '@/settings/sections/AccountDiagnosticsSection';
import { AccountPreferencesSection } from '@/settings/sections/AccountPreferencesSection';
import {
  AccountProfilePlaceholder,
  AccountProfileSection,
} from '@/settings/sections/AccountProfileSection';
import { AccountSessionsSection } from '@/settings/sections/AccountSessionsSection';
import {
  AccountWorkspacesPlaceholder,
  AccountWorkspacesSection,
} from '@/settings/sections/AccountWorkspacesSection';
import { BackgroundProcessSection } from '@/settings/sections/BackgroundProcessSection';
import { DeviceAgentConnections } from '@/settings/sections/DeviceAgentConnectionsPage';
import { HotkeysSection } from '@/settings/sections/HotkeysSection';
import { LocalDiagnosticsSection } from '@/settings/sections/LocalDiagnosticsSection';
import { PluginsSection } from '@/settings/sections/PluginsSection';
import { SpellingSection } from '@/settings/sections/SpellingSection';
import { useAccountDeletionHost } from './account-deletion-host';
import type { AccountPagePath, AccountReturn } from './account-return';
import {
  ACCOUNT_ABOUT_PATH,
  ACCOUNT_AGENT_CONNECTIONS_PATH,
  ACCOUNT_BACKGROUND_PROCESS_PATH,
  ACCOUNT_DIAGNOSTICS_PATH,
  ACCOUNT_HOTKEYS_PATH,
  ACCOUNT_LOCAL_DIAGNOSTICS_PATH,
  ACCOUNT_PAGE_PATH,
  ACCOUNT_PLUGINS_PATH,
  ACCOUNT_PROFILE_PATH,
  ACCOUNT_SPELLING_PATH,
  ACCOUNT_WORKSPACES_PATH,
  accountReturnState,
  useAccountReturn,
} from './account-return';
import { landAfterLeaving } from './land-after-leaving';
import { ShellLoadError } from './ShellLoadError';
import type { SettingsLayer } from './settings-sections';

interface AccountPage {
  readonly layer: SettingsLayer;
  readonly path: AccountPagePath;
}

import { useSignedInAccount } from './shell-data';

const ShownOriginContext = createContext<{ readonly origin: AccountReturn | null } | null>(null);

function usePageOrigin(): AccountReturn | null {
  const shown = use(ShownOriginContext);
  const carried = useAccountReturn();
  return shown === null ? carried : shown.origin;
}

function useOpenAccountPage(section: AccountPage): () => void {
  const router = useRouter();
  const accountReturn = usePageOrigin();
  return settingsPageOpener(
    () => void router.navigate({ to: section.path, state: accountReturnState(accountReturn) }),
  );
}

function AccountProfileContent({ section }: { readonly section: AccountPage }) {
  const { t } = useLingui();
  const open = useOpenAccountPage(section);
  const followed = useAccountSettingsRoot()?.followed ?? null;
  const account = useSignedInAccount();
  const deletion = useAccountDeletionHost();
  if (account.data === undefined || followed === null)
    return account.isError ? (
      <ShellLoadError
        message={t`Couldn't load account details.`}
        onRetry={() => void account.refetch()}
      />
    ) : (
      <AccountProfilePlaceholder />
    );
  const accountId = account.data.id;
  return (
    <>
      <AccountProfileSection
        host={followed.host}
        scope={followed.scope}
        account={account.data}
        location={t`your account`}
        open={open}
      />
      <AccountSessionsSection key={accountId} accountId={accountId} />
      <AccountDeletionSection
        accountId={accountId}
        open={(place) => deletion.open(accountId, place)}
        deleted={() => deletion.deleted(accountId)}
        browserUrl={
          isDesktopPage()
            ? new URL(ACCOUNT_PROFILE_PATH, configuredClients().cloudServer).href
            : null
        }
        handlesAccountAnswer={deletion.handlesAccountAnswer}
      />
    </>
  );
}

function AccountPreferencesContent({ section }: { readonly section: AccountPage }) {
  const tools = useOptionalSavedThemeEditor();
  const revealThemes = useEffectEvent(() => tools?.setColorThemesOpen(true));
  const request = useRouterState({ select: (state) => state.location.searchStr });
  useEffect(() => {
    if (new URLSearchParams(request).get('colorThemes') === 'open') revealThemes();
  }, [request]);
  const { t } = useLingui();
  const open = useOpenAccountPage(section);
  return (
    <AccountPreferencesSection
      location={t`Appearance and editing`}
      open={open}
      unavailable={({ retry }) => (
        <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={retry} />
      )}
    />
  );
}

function AccountWorkspacesContent() {
  const { t } = useLingui();
  const router = useRouter();
  const origin = usePageOrigin();
  const followed = useAccountSettingsRoot()?.followed ?? null;
  const account = useSignedInAccount();
  if (followed === null)
    return account.isError ? (
      <ShellLoadError
        message={t`Couldn't load account details.`}
        onRetry={() => void account.refetch()}
      />
    ) : (
      <AccountWorkspacesPlaceholder />
    );
  return (
    <AccountWorkspacesSection
      host={followed.host}
      scope={followed.scope}
      left={(entry, remaining) => {
        if (origin?.workspace !== entry.alias && remaining.length > 0) return;
        landAfterLeaving(router, followed.scope.accountId, remaining);
      }}
    />
  );
}

function AboutContent({ section }: { readonly section: AccountPage }) {
  const open = useOpenAccountPage(section);
  const bridge = window.okDesktop;
  return bridge === undefined ? null : <AboutUpdatesSection bridge={bridge} open={open} />;
}

function DevicePageContent({
  section,
  page: Page,
}: {
  readonly section: AccountPage;
  readonly page: (props: { readonly open: () => void }) => ReactNode;
}) {
  return <Page open={useOpenAccountPage(section)} />;
}

export function AccountPageContent({
  section,
  origin,
}: {
  readonly section: AccountPage;
  readonly origin?: AccountReturn | null;
}) {
  if (origin === undefined) return <PageContent section={section} />;
  return (
    <ShownOriginContext value={{ origin }}>
      <PageContent section={section} />
    </ShownOriginContext>
  );
}

function PageContent({ section }: { readonly section: AccountPage }) {
  const path = section.path;
  switch (path) {
    case ACCOUNT_PROFILE_PATH:
      return <AccountProfileContent section={section} />;
    case ACCOUNT_PAGE_PATH:
      return <AccountPreferencesContent section={section} />;
    case ACCOUNT_HOTKEYS_PATH:
      return <HotkeysSection />;
    case ACCOUNT_AGENT_CONNECTIONS_PATH:
      return section.layer === 'device' ? (
        <DeviceAgentConnections />
      ) : (
        <AccountAgentConnectionsSection origin={configuredClients().cloudServer} />
      );
    case ACCOUNT_WORKSPACES_PATH:
      return <AccountWorkspacesContent />;
    case ACCOUNT_DIAGNOSTICS_PATH:
      return <AccountDiagnosticsSection />;
    case ACCOUNT_ABOUT_PATH:
      return <AboutContent section={section} />;
    case ACCOUNT_BACKGROUND_PROCESS_PATH:
      return <DevicePageContent section={section} page={BackgroundProcessSection} />;
    case ACCOUNT_PLUGINS_PATH:
      return <DevicePageContent section={section} page={PluginsSection} />;
    case ACCOUNT_LOCAL_DIAGNOSTICS_PATH:
      return <DevicePageContent section={section} page={LocalDiagnosticsSection} />;
    case ACCOUNT_SPELLING_PATH:
      return <DevicePageContent section={section} page={SpellingSection} />;
    default: {
      const exhaustive: never = path;
      return exhaustive;
    }
  }
}
