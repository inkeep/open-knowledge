import { desktopProductForCliCommand } from '@inkeep/openknowledge-core/constants/product';
import type { BackgroundHostAddresses } from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import type { BackgroundProcessState } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { subscribeToReturn } from '@/lib/return-refresh';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsReadOnlyRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsRowNote } from '@/settings/kit/settings-row-note';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';

export interface AgentConnectionAddressesSectionProps {
  readonly origin?: string | null;
  readonly backgroundProcess?: BackgroundProcessState | null;
  readonly readAddresses?: () => Promise<BackgroundHostAddresses | null>;
}

const noStatus = () => null;
const noSubscription = () => () => {};

async function readDeviceAddresses(): Promise<BackgroundHostAddresses | null> {
  return windowBridge().cloud.backgroundHost?.addresses() ?? null;
}

export function AgentConnectionAddressesSection({
  origin,
  backgroundProcess,
  readAddresses = readDeviceAddresses,
}: AgentConnectionAddressesSectionProps = {}) {
  const { t } = useLingui();
  const background =
    backgroundProcess === undefined
      ? (clients().thisComputer?.backgroundProcess ?? null)
      : backgroundProcess;
  const status = useSyncExternalStore(
    background?.subscribe ?? noSubscription,
    background?.current ?? noStatus,
    noStatus,
  );
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (status === null) return;
    let latest = 0;
    const refresh = () => {
      const current = ++latest;
      void readAddresses().then(
        (answer) => {
          if (current === latest)
            setUnavailable(status === 'running' && answer?.localMcpUrl === null);
        },
        () => {},
      );
    };
    refresh();
    const unsubscribe = subscribeToReturn(refresh);
    return () => {
      latest++;
      unsubscribe();
    };
  }, [readAddresses, status]);
  const device = origin === null;
  if (origin === undefined && status === null) return null;
  const product = desktopProductForCliCommand(window.okDesktop?.cliCommandName);
  return (
    <SettingsSectionLayout
      entry="deviceAgents.connect"
      description={
        device ? (
          <Trans>
            Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or
            tray icon, and reopen to connect Cloud
          </Trans>
        ) : origin === undefined ? undefined : (
          <Trans>Paste an MCP address into your AI tool's connector settings.</Trans>
        )
      }
    >
      <SettingsActionGroup>
        {device ? (
          <SettingsReadOnlyRow entry="deviceAgents.mode">
            <Trans>Local brains only</Trans>
          </SettingsReadOnlyRow>
        ) : origin === undefined ? null : (
          <SettingsReadOnlyRow entry="deviceAgents.cloud">
            <SettingsUrlValue origin={origin} path="mcp" copyLabel={t`Copy Cloud MCP address`} />
          </SettingsReadOnlyRow>
        )}
        {status === null ? null : status === 'running' && unavailable ? (
          <SettingsActionRow entry="deviceAgents.local" action={null}>
            <SettingsRowLabel
              description={device ? t`Local brains only` : t`Local and Cloud brains`}
            />
            <SettingsRowNote>{t`MCP address unavailable on this device`}</SettingsRowNote>
          </SettingsActionRow>
        ) : (
          <SettingsReadOnlyRow
            entry="deviceAgents.local"
            description={device ? t`Local brains only` : undefined}
          >
            <SettingsUrlValue
              origin={`http://127.0.0.1:${product.gatewayPort}`}
              path="mcp"
              copyLabel={t`Copy MCP URL`}
            />
          </SettingsReadOnlyRow>
        )}
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}
