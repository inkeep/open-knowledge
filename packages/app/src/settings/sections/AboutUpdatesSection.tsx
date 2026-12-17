import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { Button } from '@/components/ui/base-button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Spinner } from '@/components/ui/spinner';
import { watchDesktopAbout } from '@/lib/desktop-about-watch';
import type { OkAboutInfo, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { cn } from '@/lib/utils';
import { useSettingNote } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsReadOnlyRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsStatusLine } from '@/settings/kit/settings-row';
import { settingRowWrite, useSavedCheck } from '@/settings/kit/settings-row-write';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsSwitchRowBody } from '@/settings/kit/settings-switch-row';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useDesktopOperationWrite } from '@/settings/kit/use-desktop-operation-write';
import type { SettingChange } from '@/settings/root/setting-names';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import { useSettingsEntryText } from '@/settings/search/settings-search';

interface AboutUpdatesProps {
  readonly bridge: OkDesktopBridge;
  readonly open: () => void;
}
export function AboutUpdatesSection(props: AboutUpdatesProps) {
  if (props.bridge.config?.updateEligibility !== 'self-managed')
    return <VendorUpdates {...props} />;
  return (
    <SettingsSectionLayout entry="about.section" hideTitle>
      <SettingsActionGroup>
        <SettingsReadOnlyRow entry="about.version">v{props.bridge.appVersion}</SettingsReadOnlyRow>
        <SettingsReadOnlyRow entry="about.updates">
          <Trans>Rebuild from newer source and reopen the app</Trans>
        </SettingsReadOnlyRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}
function VendorUpdates({ bridge, open }: AboutUpdatesProps) {
  const { t } = useLingui();
  const title = useSettingsEntryText('about.section').label;
  const label = useSettingsEntryText('about.autoUpdate').label;
  const [about, setAbout] = useState<OkAboutInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const errorId = useId();
  const settings = useSettingsRead(['updates.mode']);
  const mode = useSetting('updates.mode', { setting: label, location: title, open });
  const write = useSavedCheck(settingRowWrite(mode));
  const note = useSettingNote('updates.mode', mode.entry, label, () =>
    write.commit({ kind: 'reset' }),
  );
  const check = useDesktopOperationWrite<void, never>(async () => {
    await bridge.update.checkNow();
    return { kind: 'succeeded' };
  });
  useEffect(
    () =>
      watchDesktopAbout(bridge, {
        logLabel: 'about-updates',
        onAbout: setAbout,
        onManualCheck: ({ phase }) => setChecking(phase === 'started'),
      }),
    [bridge],
  );
  const paused = settings.unreadable.length > 0;
  const available = about?.updateChecks === 'available';
  return (
    <SettingsSectionForm
      entry="about.section"
      hideTitle
      location={title}
      open={open}
      values={{ automatic: mode.value === 'automatic' }}
    >
      {available && <UnreadableSettingsNotice unreadable={settings.unreadable} />}
      <SettingsActionGroup>
        <SettingsActionRow
          entry="about.version"
          action={
            about && (
              <a
                className={cn(buttonVariants({ variant: 'outline-mono', size: 'sm' }))}
                href={about.releaseNotesUrl}
                onClick={(event) => {
                  event.preventDefault();
                  void bridge.shell.openExternal(about.releaseNotesUrl);
                }}
              >
                <Trans>Release notes</Trans>
                <ArrowUpRight />
              </a>
            )
          }
        >
          <SettingsRowLabel
            label={about?.productName ?? t`Version`}
            description={`v${about?.version ?? bridge.appVersion}`}
          />
        </SettingsActionRow>
        {about && (
          <SettingsActionRow
            entry="about.updates"
            action={
              <div className="flex min-w-0 flex-col items-end gap-1">
                <Button
                  variant="outline-mono"
                  size="sm"
                  disabled={!available}
                  aria-disabled={checking || undefined}
                  // oxlint-disable-next-line shadcn/no-restyle -- Button only dims native disabled controls. This busy action stays focusable.
                  className="aria-disabled:opacity-50"
                  aria-describedby={errorId}
                  onClick={() => {
                    if (!checking) check.commit();
                  }}
                >
                  {checking ? (
                    <>
                      <Spinner aria-hidden="true" />
                      <span>
                        <Trans>Checking for updates</Trans>
                      </span>
                    </>
                  ) : (
                    <span>
                      <Trans>Check for updates</Trans>
                    </span>
                  )}
                </Button>
                <SettingsStatusLine
                  id={errorId}
                  status={typeof check.status === 'object' ? check.status : 'idle'}
                />
              </div>
            }
          >
            <SettingsRowLabel
              description={available ? undefined : t`Automatic updates are not available right now`}
            />
          </SettingsActionRow>
        )}
        {available && mode.answeredEntry !== undefined && (
          <SettingsSwitchRowBody
            name="automatic"
            entry="about.autoUpdate"
            write={write}
            viewOnly={!mode.canChange}
            intent={(checked): SettingChange<'updates.mode'> => ({
              kind: 'set',
              value: checked ? 'automatic' : 'manual',
            })}
            description={
              paused
                ? t`Automatic updates are paused until this device's settings file can be read.`
                : mode.value === 'automatic'
                  ? t`OpenKnowledge checks for and downloads updates in the background.`
                  : t`OpenKnowledge doesn't check for or download updates on its own. Check for updates still works when you want a newer version.`
            }
            note={note}
          />
        )}
        {available &&
          (settings.failed ? (
            <ShellLoadError
              message={t`This section couldn't be loaded.`}
              onRetry={settings.retry}
            />
          ) : (
            !mode.placeAnswered && (
              <div aria-busy="true">
                <span className="sr-only">
                  <Trans>Loading</Trans>
                </span>
                <SettingsActionRowSkeleton value="short" />
              </div>
            )
          ))}
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}
