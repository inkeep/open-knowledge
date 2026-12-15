import type { OkWindowsTerminalShellsResult } from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  WindowsTerminalShell,
  WindowsTerminalShellChoice,
} from '@inkeep/openknowledge-core/settings';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { windowsTerminalShellName } from '@/lib/windows-terminal-shell-name';
import { SettingSelectRow, settingFieldPick, useSettingNote } from '@/settings/kit/setting-rows';
import {
  SettingsActionGroup,
  SettingsActionRowSkeleton,
  SettingsViewOnlyRow,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { UnreadableSettingsNotice } from '@/settings/kit/unreadable-settings-notice';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';
import { useSettingsEntryText } from '@/settings/search/settings-search';

export interface WindowsTerminalShellSectionProps {
  readonly windowsShells: () => Promise<OkWindowsTerminalShellsResult>;
  readonly location: string;
  readonly open: () => void;
}

export function WindowsTerminalShellSection({
  windowsShells,
  location,
  open,
}: WindowsTerminalShellSectionProps) {
  const { t } = useLingui();
  const settings = useSettingsRead(['terminal.windowsShell']);
  const shell = useSetting('terminal.windowsShell');
  const found = useQuery({
    queryKey: [DEVICE_ROOT, 'windows-terminal-shells'],
    queryFn: () => windowsShells(),
    meta: { diagnostic: 'windows-terminal-shells' },
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    networkMode: 'always',
    retry: false,
  });
  if (settings.failed)
    return (
      <ShellLoadError
        message={t`This section couldn't be loaded.`}
        onRetry={settings.retry}
        worksOffline
      />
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
  const list =
    found.data !== undefined
      ? found.data.shells
          .filter(
            (entry) =>
              entry.status === 'found' ||
              (entry.status === 'unknown' && entry.shell === shell.value),
          )
          .map((entry) => entry.shell)
      : found.status === 'pending'
        ? 'finding'
        : 'failed';
  return (
    <SettingsSectionForm
      entry="deviceAgents.terminalShellSection"
      hideTitle
      location={location}
      open={open}
      values={{ shell: settingFieldPick(shell, shell.value) }}
    >
      <UnreadableSettingsNotice unreadable={settings.unreadable} />
      <SettingsActionGroup>
        {typeof list === 'string' ? (
          <ShellListUnavailable state={list} />
        ) : (
          <ShellPicker offered={list} chosen={shell.value} />
        )}
      </SettingsActionGroup>
    </SettingsSectionForm>
  );
}

function useChoiceName(): (choice: WindowsTerminalShellChoice) => string {
  const { t } = useLingui();
  return (choice) => (choice === 'automatic' ? t`Automatic` : windowsTerminalShellName(choice));
}

function ShellPicker({
  offered,
  chosen,
}: {
  readonly offered: readonly WindowsTerminalShell[];
  readonly chosen: WindowsTerminalShellChoice;
}) {
  const { t } = useLingui();
  const nameOf = useChoiceName();
  const missing = chosen !== 'automatic' && !offered.includes(chosen);
  const missingName = nameOf(chosen);
  return (
    <SettingSelectRow
      setting="terminal.windowsShell"
      name="shell"
      entry="deviceAgents.terminalShell"
      description={missing ? t`New terminal tabs use Automatic instead` : undefined}
      options={(['automatic', ...offered] as const).map((choice) => ({
        value: choice,
        label: nameOf(choice),
      }))}
      unlisted={missing ? { value: chosen, label: t`${missingName} (not found)` } : undefined}
      intent={(picked) => ({ kind: 'set', value: picked as WindowsTerminalShellChoice })}
    />
  );
}

function ShellListUnavailable({ state }: { readonly state: 'finding' | 'failed' }) {
  const { t } = useLingui();
  const nameOf = useChoiceName();
  const label = useSettingsEntryText('deviceAgents.terminalShell').label;
  const shell = useSetting('terminal.windowsShell');
  const note = useSettingNote('terminal.windowsShell', shell.entry, label);
  return (
    <div aria-busy={state === 'finding'}>
      <SettingsViewOnlyRow
        entry="deviceAgents.terminalShell"
        description={
          state === 'finding'
            ? t`Finding the shells on this computer`
            : t`Couldn't list the shells on this computer`
        }
        value={nameOf(shell.value)}
        note={note}
      />
    </div>
  );
}
