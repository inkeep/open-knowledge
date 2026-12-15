import type { OkSettingsSection } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  ACCOUNT_AGENT_CONNECTIONS_SECTION,
  ACCOUNT_PREFERENCES_SECTION,
  type AccountPageHost,
  accountSettingsPages,
  DEVICE_ABOUT_SECTION,
  DEVICE_BACKGROUND_PROCESS_SECTION,
  DEVICE_PLUGINS_SECTION,
  DEVICE_SPELLING_SECTION,
  firstDeviceSettingsPage,
  type SettingsSection,
} from './settings-sections';

const sections = {
  'agent-connections': ACCOUNT_AGENT_CONNECTIONS_SECTION,
  'background-process': DEVICE_BACKGROUND_PROCESS_SECTION,
  about: DEVICE_ABOUT_SECTION,
  plugins: DEVICE_PLUGINS_SECTION,
  spelling: DEVICE_SPELLING_SECTION,
} satisfies Record<OkSettingsSection, SettingsSection>;

function pageOf(
  section: (typeof sections)[OkSettingsSection] | typeof ACCOUNT_PREFERENCES_SECTION,
) {
  return { label: section.label, path: section.home.path };
}

export function settingsPageDestination(
  section: OkSettingsSection | null,
  desktop: boolean,
  host: AccountPageHost,
) {
  if (section !== null) return pageOf(sections[section]);
  if (!desktop) return pageOf(ACCOUNT_PREFERENCES_SECTION);
  const pages = accountSettingsPages(host);
  const landing = host.signedIn ? pages[0] : firstDeviceSettingsPage(pages);
  return landing === undefined ? pageOf(ACCOUNT_PREFERENCES_SECTION) : landing;
}
