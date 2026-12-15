import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { accountReturnState, useAccountReturn } from '@/cloud-web/account-return';
import { DEVICE_AGENT_CONNECTIONS_SECTION } from '@/cloud-web/settings-sections';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import { clients } from '@/lib/data/clients/installed-clients';
import { settingsPageOpener } from '@/lib/data/settings-write-notice';
import { AgentConnectionAddressesSection } from './AgentConnectionAddressesSection';
import { AgentMenusSection } from './AgentMenusSection';
import { AgentToolsSection } from './AgentToolsSection';
import { TerminalCommandSection } from './TerminalCommandSection';
import { WindowsTerminalShellSection } from './WindowsTerminalShellSection';
import { offersWindowsTerminalShell } from './windows-terminal-shell';

export function DeviceAgentConnections() {
  const { t } = useLingui();
  const router = useRouter();
  const accountReturn = useAccountReturn();
  const [refreshKey, setRefreshKey] = useState(0);
  const { states } = useInstalledAgents();
  const clis = useInstalledClis();
  const installed = { apps: states, clis };
  const bridge = window.okDesktop;
  const location = t(DEVICE_AGENT_CONNECTIONS_SECTION.label);
  const open = settingsPageOpener(
    () =>
      void router.navigate({
        to: DEVICE_AGENT_CONNECTIONS_SECTION.home.path,
        state: accountReturnState(accountReturn),
      }),
  );
  return (
    <>
      <AgentToolsSection installed={installed} refreshKey={refreshKey} />
      <TerminalCommandSection onChanged={() => setRefreshKey((key) => key + 1)} />
      {bridge && offersWindowsTerminalShell(bridge.platform) ? (
        <WindowsTerminalShellSection
          windowsShells={() => bridge.terminal.windowsShells()}
          location={location}
          open={open}
        />
      ) : null}
      <AgentConnectionAddressesSection origin={clients().cloudServer} />
      <AgentMenusSection installed={installed} location={location} open={open} />
    </>
  );
}
