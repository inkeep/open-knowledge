import { describe, expect, test } from 'vitest';
import { brainCapabilities } from '@/lib/brain-capabilities';
import {
  ACCOUNT_AGENT_CONNECTIONS_PATH,
  ACCOUNT_PAGE_PATH,
  ACCOUNT_PLUGINS_PATH,
  ACCOUNT_PROFILE_PATH,
} from './account-return';
import { settingsPageDestination } from './settings-page-destination';
import { accountSettingsPages } from './settings-sections';

const desktopCapabilities = { ...brainCapabilities({}), desktopWindow: true };

describe('where Settings opens', () => {
  test('signed out on the desktop, it opens the first device page the sidebar offers', () => {
    const host = { capabilities: desktopCapabilities, signedIn: false };
    const sidebarDevicePages = accountSettingsPages(host).filter((page) => page.layer === 'device');
    expect(sidebarDevicePages[0]?.path).toBe(ACCOUNT_AGENT_CONNECTIONS_PATH);
    expect(settingsPageDestination(null, true, host).path).toBe(sidebarDevicePages[0]?.path);
  });

  test('signed in on the desktop, it opens Profile', () => {
    const host = { capabilities: desktopCapabilities, signedIn: true };
    expect(settingsPageDestination(null, true, host).path).toBe(ACCOUNT_PROFILE_PATH);
  });

  test('in a browser, it opens Preferences', () => {
    const host = { capabilities: brainCapabilities({}), signedIn: true };
    expect(settingsPageDestination(null, false, host).path).toBe(ACCOUNT_PAGE_PATH);
  });

  test('a named section opens its own page whatever the account state', () => {
    for (const signedIn of [true, false]) {
      const host = { capabilities: desktopCapabilities, signedIn };
      expect(settingsPageDestination('plugins', true, host).path).toBe(ACCOUNT_PLUGINS_PATH);
      expect(settingsPageDestination('agent-connections', true, host).path).toBe(
        ACCOUNT_AGENT_CONNECTIONS_PATH,
      );
    }
  });
});
