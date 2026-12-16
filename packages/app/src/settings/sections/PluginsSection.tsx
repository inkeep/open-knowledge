import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { PluginBetaBadge } from '@/components/settings/PluginBetaBadge';
import {
  SlidevPluginReportStatus,
  SlidevPluginSizeNote,
  useSlidevPluginReport,
} from '@/components/slidev-plugin';
import { TextLink } from '@/components/ui/text-link';
import { DOCS_URL } from '@/lib/social-links';
import { SettingSwitchRow } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
  SettingsSearchedText,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import {
  SettingsSearchAbsent,
  SettingsSearchLoading,
  SettingsSearchRow,
  useSettingsEntryText,
} from '@/settings/search/settings-search';

const SLIDEV_DOCS = `${DOCS_URL}/plugins/slidev`;

export function PluginsSection({ open }: { readonly open: () => void }) {
  const { t } = useLingui();
  const settings = useSettingsRead(['slides.enabled']);
  const setting = useSetting('slides.enabled');
  const report = useSlidevPluginReport();
  const [statusRegion, setStatusRegion] = useState<HTMLDivElement | null>(null);
  const size = report.data?.size;
  const showStatus = setting.answeredEntry?.value === true && settings.unreadable.length === 0;
  const showReport =
    report.data === undefined ? report.errorUpdateCount > 0 : report.data.status.state !== 'absent';
  const slidevDescription = useSettingsEntryText('plugins.slidev').description;
  const docsLink = (
    <TextLink href={SLIDEV_DOCS} external aria-label={t`Learn more about Slidev`}>
      <Trans>Learn more</Trans>
    </TextLink>
  );
  return (
    <SettingsSectionForm
      entry="plugins.section"
      description={
        <>
          <Trans>Plugins apply to every brain on this device.</Trans> {docsLink}
        </>
      }
      hideTitle
      location={t`Plugins`}
      open={open}
      values={{ enabled: setting.value }}
    >
      {settings.failed ? (
        <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={settings.retry} />
      ) : !settings.ready ? (
        <SettingsSearchLoading>
          <div aria-busy="true">
            <span className="sr-only">
              <Trans>Loading</Trans>
            </span>
            <SettingsActionGroup>
              <SettingsActionRowSkeleton value="short" />
            </SettingsActionGroup>
          </div>
        </SettingsSearchLoading>
      ) : (
        <>
          <UnreadableSettingsNotice unreadable={settings.unreadable} />
          <SettingsActionGroup>
            <SettingSwitchRow
              setting="slides.enabled"
              name="enabled"
              entry="plugins.slidev"
              badge={<PluginBetaBadge />}
              description={
                <>
                  <SettingsSearchedText>{slidevDescription}</SettingsSearchedText>
                  {size && (
                    <>
                      {' '}
                      <SlidevPluginSizeNote size={size} />
                    </>
                  )}
                </>
              }
            />
            {showStatus && (
              <SettingsSearchRow entry="plugins.slidevStatus">
                <div
                  ref={setStatusRegion}
                  role="status"
                  aria-label={t`Slidev status`}
                  aria-live="polite"
                  tabIndex={-1}
                  className="border-b-0 outline-none *:border-b *:border-border"
                >
                  {statusRegion && showReport ? (
                    <SettingsActionRow
                      entry="plugins.slidevStatus"
                      action={
                        <SlidevPluginReportStatus
                          report={report}
                          focusRegion={() => statusRegion.focus()}
                          buttonVariant="outline-mono"
                        />
                      }
                    >
                      <SettingsRowLabel />
                    </SettingsActionRow>
                  ) : (
                    <SettingsSearchAbsent />
                  )}
                </div>
              </SettingsSearchRow>
            )}
          </SettingsActionGroup>
        </>
      )}
    </SettingsSectionForm>
  );
}
