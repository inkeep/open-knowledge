import { Trans, useLingui } from '@lingui/react/macro';
import { SettingsActionGroup, SettingsReadOnlyRow } from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';

export function AccountAgentConnectionsSection({ origin }: { readonly origin: string }) {
  const { t } = useLingui();
  return (
    <SettingsSectionLayout
      entry="accountAgents.connect"
      description={
        <Trans>
          Paste the MCP address into your AI tool's MCP or connector settings to reach every cloud
          brain you can open.
        </Trans>
      }
    >
      <SettingsActionGroup>
        <SettingsReadOnlyRow entry="accountAgents.mcpAddress">
          <SettingsUrlValue path="mcp" origin={origin} copyLabel={t`Copy MCP address`} />
        </SettingsReadOnlyRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}
