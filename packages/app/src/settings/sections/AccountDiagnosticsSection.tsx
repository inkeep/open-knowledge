import { Trans, useLingui } from '@lingui/react/macro';
import { useRef } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { Button } from '@/components/ui/base-button';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Switch } from '@/components/ui/base-switch';
import { TextLink, TextLinkButton } from '@/components/ui/text-link';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import {
  clearLocalDiagnosticRecordings,
  deleteLocalDiagnosticRecordingsForSwitchOff,
} from '@/lib/local-diagnostics/recorder';
import { toast } from '@/lib/toast';
import { useSettingNote } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
  SettingsSearchedText,
  SettingsViewOnlyRow,
} from '@/settings/kit/settings-action-row';
import {
  SettingsRowControl,
  SettingsRowDescription,
  viewOnlyStatus,
} from '@/settings/kit/settings-row';
import { SettingsFieldNote } from '@/settings/kit/settings-row-note';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsViewOnlySwitch } from '@/settings/kit/settings-view-only-focus';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';

export function AccountDiagnosticsSection() {
  const { t } = useLingui();
  const { label, description: rowDescription } = useSettingsEntryText('accountDiagnostics.record');
  const clear = useSettingsEntryText('accountDiagnostics.clear');
  const handle = useSetting('diagnostics.record', { setting: label, completionNotice: 'feature' });
  const section = useSettingsRead(['diagnostics.record']);
  const notSaved = () =>
    toast.show({ title: t`Your change was not saved. Try again in a moment.`, tone: 'error' });
  const note = useSettingNote('diagnostics.record', handle.answeredEntry, label, () =>
    handle.reset({
      onSaved: () => toast.show({ title: t`Detailed diagnostics turned on`, tone: 'success' }),
      onFailed: () => notSaved(),
    }),
  );
  const notDeleted = () =>
    toast.show({
      title: t`Recorded detailed diagnostics could not be deleted. Try again in a moment.`,
      tone: 'error',
    });
  const turn = (on: boolean) => {
    handle.set(on, {
      onFailed: (error) => {
        if (error.failure.kind !== 'superseded') notSaved();
      },
      onApplied: (entry, saved) => {
        if (entry.value) {
          if (saved) toast.show({ title: t`Detailed diagnostics turned on`, tone: 'success' });
          else notSaved();
          return;
        }
        deleteLocalDiagnosticRecordingsForSwitchOff(entry).then(
          () => {
            if (saved)
              toast.show({
                title: t`Detailed diagnostics turned off and deleted`,
                tone: 'success',
              });
            else notSaved();
          },
          () => {
            if (saved) notDeleted();
            else
              toast.show({
                title: t`Your change was not saved, and recorded detailed diagnostics could not be deleted. Try again in a moment.`,
                tone: 'error',
              });
          },
        );
      },
    });
  };
  return (
    <SettingsSectionLayout
      entry="accountDiagnostics.section"
      description={
        // WARN: "30-minute" restates LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs in lib/local-diagnostics/recorder.ts, which docs/content/features/cloud-brains.mdx, docs/content/reference/what-openknowledge-writes.mdx, the cloud-web detailedDiagnostics copy in core/src/bug-report-consent.ts and the desktop detailed diagnostics copy in components/ReportBugDialogBody.tsx also state; change them together.
        <>
          <Trans>
            To help trace bugs, OpenKnowledge keeps a 30-minute recording of how it runs in this
            browser. It's sent only if you add it to a bug report, or as a short health note if a
            tab crashes.
          </Trans>{' '}
          <WhatsRecorded />
        </>
      }
    >
      {section.failed && (
        <ShellLoadError message={t`This section couldn't be loaded.`} onRetry={section.retry} />
      )}
      <SettingsActionGroup>
        {handle.state === 'loading' && (
          <div aria-busy="true">
            <span className="sr-only">
              <Trans>Loading</Trans>
            </span>
            <SettingsActionRowSkeleton value="short" />
          </div>
        )}
        {handle.answeredEntry && (
          <SettingsSearchRow entry="accountDiagnostics.record">
            <SettingsViewOnlySwitch
              viewOnly={!handle.canChange}
              view={
                <SettingsViewOnlyRow
                  entry="accountDiagnostics.record"
                  value={handle.value ? t`On` : t`Off`}
                  note={
                    handle.state === 'last-known' ? (
                      <span className="flex flex-col gap-1">
                        <span>
                          <Trans>Showing the last known choice</Trans>
                        </span>
                        {note === undefined ? null : <span>{note}</span>}
                      </span>
                    ) : (
                      note
                    )
                  }
                  status={viewOnlyStatus(handle.status)}
                />
              }
              editable={
                <Field>
                  <SettingsActionRow
                    entry="accountDiagnostics.record"
                    action={
                      <SettingsRowControl status={handle.status}>
                        <Switch checked={handle.value} onCheckedChange={turn} />
                      </SettingsRowControl>
                    }
                  >
                    <FieldLabel>
                      <SettingsSearchedText>{label}</SettingsSearchedText>
                    </FieldLabel>
                    <SettingsRowDescription>{rowDescription}</SettingsRowDescription>
                    <SettingsFieldNote>{note}</SettingsFieldNote>
                  </SettingsActionRow>
                </Field>
              }
            />
          </SettingsSearchRow>
        )}
        <SettingsActionRow
          entry="accountDiagnostics.clear"
          action={
            <Button
              variant="outline-mono"
              size="sm"
              aria-label={t`Clear recording so far`}
              onClick={() => {
                clearLocalDiagnosticRecordings().then(
                  () =>
                    toast.show({
                      title: t`Recorded detailed diagnostics deleted`,
                      tone: 'success',
                    }),
                  notDeleted,
                );
              }}
            >
              <Trans>Clear</Trans>
            </Button>
          }
        >
          <SettingsRowLabel description={clear.description} />
        </SettingsActionRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

function WhatsRecorded() {
  const { t } = useLingui();
  const popup = useRef<HTMLDivElement>(null);
  return (
    <Popover>
      <PopoverTrigger render={<TextLinkButton underline="dotted" />}>
        <Trans>What's recorded</Trans>
      </PopoverTrigger>
      <PopoverContent
        ref={popup}
        initialFocus={popup}
        align="start"
        aria-label={t`What's recorded`}
        className="max-h-(--available-height) w-80 gap-0 p-0"
      >
        <div className="min-h-0 overflow-y-auto p-3 subtle-scrollbar">
          <dl className="flex flex-col gap-2.5 leading-normal">
            <div>
              <dt className="font-medium">
                <Trans>Recorded</Trans>
              </dt>
              <dd className="text-muted-foreground">
                <Trans>
                  Errors, sync events, timings, the screens you open, and clicks, shortcuts and
                  scrolling. Edits are noted by kind, size and position, never their text.
                </Trans>
              </dd>
            </div>
            <div>
              <dt className="font-medium">
                <Trans>Never recorded</Trans>
              </dt>
              <dd className="text-muted-foreground">
                <Trans>What you type, copy, paste or search for, or ask Ask AI.</Trans>
              </dd>
            </div>
            <div>
              <dt className="font-medium">
                <Trans>Can still appear</Trans>
              </dt>
              <dd className="text-muted-foreground">
                <Trans>Page names and words from a page inside messages and errors.</Trans>
              </dd>
            </div>
            <div>
              <dt className="font-medium">
                <Trans>When it's sent</Trans>
              </dt>
              <dd className="text-muted-foreground">
                <Trans>
                  When you tick Detailed diagnostics in Report a bug. If a tab crashes, a short
                  health note, such as memory use, may be sent with the browser's crash notice.
                </Trans>
              </dd>
            </div>
          </dl>
          <p className="mt-3">
            <TextLink href={CLOUD_LINKS.detailedDiagnostics} external>
              <Trans>Full details</Trans>
            </TextLink>
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
