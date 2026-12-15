import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { SettingsFile } from '@inkeep/openknowledge-core/server';
import { deviceBrainSectionPath, type SettingEntry } from '@inkeep/openknowledge-core/settings';
import { settingsFileStore } from '@inkeep/openknowledge-server';

import { createDeviceBrainSectionSettings } from './device-settings.ts';

type DeviceBrainList = readonly (SettingEntry & { readonly per: readonly ['device', 'brain'] })[];

export function createDeviceBrainSettings<L extends DeviceBrainList>(options: {
  readonly settings: L;
  readonly file: SettingsFile;
  readonly changed: () => void;
}) {
  return (brain: BrainIdentity) => {
    const store = settingsFileStore(options.file, { sectionPath: deviceBrainSectionPath(brain) });
    return createDeviceBrainSectionSettings({
      settings: options.settings,
      store,
      changed: options.changed,
    });
  };
}

export type LocalEndpointDeviceBrainSettings = ReturnType<
  typeof createDeviceBrainSettings<DeviceBrainList>
>;
