import {
  FILE_SETTING_SOURCES,
  type SettingReading,
  type SettingsList,
  type SettingsReading,
} from '@inkeep/openknowledge-core/settings';

export const UNUSABLE_CHOICE: unique symbol = Symbol('a stored value the setting cannot use');

const KNOWN_SOURCES: ReadonlySet<string> = new Set(FILE_SETTING_SOURCES);

type ServedRows = Readonly<Record<string, SettingReading<unknown> | undefined>>;

function unrecognizedRow(
  reading: SettingsReading<SettingsList>,
  name: string,
): SettingReading<unknown> | undefined {
  const rows: ServedRows | undefined = reading.unrecognized;
  return rows !== undefined && Object.hasOwn(rows, name) ? rows[name] : undefined;
}

export function storedChoice(reading: SettingsReading<SettingsList>, name: string): unknown {
  const entries: ServedRows = reading.settings;
  const entry = entries[name];
  if (entry === undefined)
    return unrecognizedRow(reading, name) === undefined ? undefined : UNUSABLE_CHOICE;
  if (entry.source === 'default') return undefined;
  return entry.source === 'chosen' ? entry.value : UNUSABLE_CHOICE;
}

export function observesStoredChoice(
  reading: SettingsReading<SettingsList>,
  name: string,
): boolean {
  if (reading.unreadable !== undefined) return false;
  const entries: ServedRows = reading.settings;
  const entry = entries[name] ?? unrecognizedRow(reading, name);
  return entry !== undefined && KNOWN_SOURCES.has(entry.source);
}
