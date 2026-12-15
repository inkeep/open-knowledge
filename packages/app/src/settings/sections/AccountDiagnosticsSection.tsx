import { Trans, useLingui } from '@lingui/react/macro';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { Button } from '@/components/ui/base-button';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Switch } from '@/components/ui/base-switch';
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
        // WARN: "the last half hour" and "the last 10 minutes" restate LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs and highVolumeMaxAgeMs in lib/local-diagnostics/recorder.ts, which docs/content/features/cloud-brains.mdx, docs/content/reference/what-openknowledge-writes.mdx, the cloud-web detailedDiagnostics copy in core/src/bug-report-consent.ts and the desktop detailed diagnostics copy in components/ReportBugDialogBody.tsx also state, "every 30 seconds" restates PAGE_SAMPLE_EVERY_MS in lib/local-diagnostics/page-lifecycle.ts, which cloud-brains.mdx and those two copies also state, and cloud-brains.mdx's "every 5 seconds" restates HEARTBEAT_EVERY_MS there; change them together.
        <>
          <Trans>
            To help trace a bug, OpenKnowledge keeps a detailed recording of how it runs in this
            browser: the last half hour of console messages and errors, connection and sync events,
            timings, the screens shown, the edits made in pages by kind, size and position, never
            their text, and sudden scroll jumps, plus the last 10 minutes of clicks, shortcuts, the
            Home, End, Page Up and Page Down keys, arrow keys held with a modifier key, F or G held
            with Control or Command, scrolling, and copy and paste. Keys that type text, the labels
            of what you click and clipboard contents are never recorded. In messages and errors,
            recognized secrets are removed and the names of pages opened in this tab are replaced by
            labels where they are recognized, but page names and other text can still appear, and a
            label can sometimes confirm a guessed page name. OpenKnowledge does not send it anywhere
            on its own, apart from the tab's latest health described below.
          </Trans>{' '}
          <Trans>
            It also notes whether each Ask AI message was sent or held, never its text, and a short
            fingerprint of a block's source each time the editor switches it between raw source and
            its formatted view.
          </Trans>{' '}
          <Trans>
            Someone who guesses a block's exact source can check the guess against its fingerprint.
          </Trans>{' '}
          <Trans>
            To help tell a crash from a normal close, it also notes the tab's health. Every 30
            seconds and when you switch away, it notes the tab's memory use, element count and the
            editors it keeps in memory. It notes when the tab is hidden or shown, when the browser
            freezes, resumes or restores it, and when you close it, reload it or go to another
            address in it. When the tab loads, it notes how it was opened and whether the browser
            had unloaded it to save memory. It also notes whether the tab's last load ended without
            you closing it, reloading it or going elsewhere, and when that load started, was last
            seen and froze, its memory use when last seen, and the length, match count, document
            size and timing of its last Find in the visual editor. Each Find in the visual editor,
            the skill viewer or a skill's preview is noted by the length of your search and its
            match count, never what you searched for, with the document's size and, in the visual
            editor, whether Match case or Whole word was on.
          </Trans>{' '}
          <Trans>
            The recording stays on this device unless you select it in a bug report. While it is on,
            in a browser built on Chromium 145 or later, such as Chrome or Edge, the tab's latest
            health, never its content, is added to the crash notice the browser may send
            OpenKnowledge Cloud if the tab crashes. Turning the recording off stops only that health
            entry: a browser built on Chromium 139 or later may send the crash notice itself either
            way.
          </Trans>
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
              aria-label={t`Clear recorded detailed diagnostics`}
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
