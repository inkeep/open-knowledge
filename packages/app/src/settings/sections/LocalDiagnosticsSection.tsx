import { Trans, useLingui } from '@lingui/react/macro';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { SettingSwitchRow } from '@/settings/kit/setting-rows';
import { SettingsActionGroup, SettingsActionRowSkeleton } from '@/settings/kit/settings-action-row';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useSettingsRead, useSettingValue } from '@/settings/root/use-setting';

export function LocalDiagnosticsSection({ open }: { readonly open: () => void }) {
  const { t } = useLingui();
  const settings = useSettingsRead(['diagnostics.record']);
  const enabled = useSettingValue('diagnostics.record');
  if (settings.failed)
    return (
      <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={settings.retry} />
    );
  if (!settings.ready)
    return (
      <div aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          <SettingsActionRowSkeleton value="short" />
        </SettingsActionGroup>
      </div>
    );
  return (
    <SettingsSectionForm
      entry="localDiagnostics.section"
      hideTitle
      location={t`Diagnostics`}
      open={open}
      values={{ enabled }}
    >
      <UnreadableSettingsNotice unreadable={settings.unreadable} />
      <SettingsActionGroup>
        <SettingSwitchRow
          setting="diagnostics.record"
          name="enabled"
          entry="localDiagnostics.record"
        />
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}
