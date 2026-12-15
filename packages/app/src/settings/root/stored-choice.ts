import type {
  SettingReading,
  SettingsList,
  SettingsReading,
} from '@inkeep/openknowledge-core/settings';

export const UNUSABLE_CHOICE: unique symbol = Symbol('a stored value the setting cannot use');

function servesUnrecognized(reading: SettingsReading<SettingsList>, name: string): boolean {
  return reading.unrecognized !== undefined && Object.hasOwn(reading.unrecognized, name);
}

export function storedChoice(reading: SettingsReading<SettingsList>, name: string): unknown {
  const entries: Readonly<Record<string, SettingReading<unknown> | undefined>> = reading.settings;
  const entry = entries[name];
  if (entry === undefined) return servesUnrecognized(reading, name) ? UNUSABLE_CHOICE : undefined;
  if (entry.source === 'default') return undefined;
  return entry.source === 'chosen' ? entry.value : UNUSABLE_CHOICE;
}

export function observesStoredChoice(
  reading: SettingsReading<SettingsList>,
  name: string,
): boolean {
  return (
    reading.unreadable === undefined &&
    (Object.hasOwn(reading.settings, name) || servesUnrecognized(reading, name))
  );
}
