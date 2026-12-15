import { homedir } from 'node:os';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  readSettingsAtStart,
  type SettingsAtStart,
} from '@inkeep/openknowledge-core/server';
import {
  type AccountSettingName,
  DEFAULT_DIAGNOSTICS_RECORD,
  type DeviceSettingName,
  type DeviceSettingValue,
} from '@inkeep/openknowledge-core/settings';

function readCliSettings<const Names extends readonly (AccountSettingName | DeviceSettingName)[]>(
  names: Names,
  home = homedir(),
) {
  const settings = readSettingsAtStart(backgroundHostPaths(currentDesktopProduct(), home), names);
  if (settings.problems.length > 0)
    process.stderr.write(
      `OpenKnowledge settings: ${settings.problems.join('; ')}. Using the default for affected settings.\n`,
    );
  return settings;
}

export function cliSettingsAtStart<
  const Names extends readonly (AccountSettingName | DeviceSettingName)[],
>(names: Names, home = homedir()): SettingsAtStart<Names>['values'] {
  return readCliSettings(names, home).values;
}

export interface FolderDiagnosticsAtStart {
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly skipAgedDiagnosticsCleanup?: true;
}

export function folderDiagnosticsAtStart(): FolderDiagnosticsAtStart {
  const { device } = readCliSettings(['diagnostics.record']);
  const entry = device.settings['diagnostics.record'];
  return !device.unreadable && (entry?.source === 'chosen' || entry?.source === 'default')
    ? { diagnosticsRecord: entry.value }
    : { diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD, skipAgedDiagnosticsCleanup: true };
}
