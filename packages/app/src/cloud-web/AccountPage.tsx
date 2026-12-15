import { AccountPageFrame } from './AccountPageFrame';
import { AccountPageContent } from './account-page-content';
import {
  ACCOUNT_AGENT_CONNECTIONS_SECTION,
  ACCOUNT_DIAGNOSTICS_SECTION,
  ACCOUNT_PREFERENCES_SECTION,
  ACCOUNT_PROFILE_SECTION,
  ACCOUNT_WORKSPACES_SECTION,
  type AccountSettingsSection,
  DEVICE_AGENT_CONNECTIONS_SECTION,
} from './settings-sections';

export function AccountSettingsPage({ section }: { readonly section: AccountSettingsSection }) {
  return (
    <AccountPageFrame section={section}>
      <AccountPageContent section={{ layer: section.layer, path: section.home.path }} />
    </AccountPageFrame>
  );
}

export function AccountProfilePage() {
  return <AccountSettingsPage section={ACCOUNT_PROFILE_SECTION} />;
}

export function AccountPage() {
  return <AccountSettingsPage section={ACCOUNT_PREFERENCES_SECTION} />;
}

export function AccountAgentConnectionsPage() {
  return <AccountSettingsPage section={ACCOUNT_AGENT_CONNECTIONS_SECTION} />;
}

export function DeviceAgentConnectionsPage() {
  return <AccountSettingsPage section={DEVICE_AGENT_CONNECTIONS_SECTION} />;
}

export function AccountWorkspacesPage() {
  return <AccountSettingsPage section={ACCOUNT_WORKSPACES_SECTION} />;
}

export function AccountDiagnosticsPage() {
  return <AccountSettingsPage section={ACCOUNT_DIAGNOSTICS_SECTION} />;
}
