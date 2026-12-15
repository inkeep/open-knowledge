import {
  brainKey,
  type CloudServer,
  type DeviceBrainId,
  parseBrainKey,
} from '@inkeep/openknowledge-core/names';
import { DEVICE_BRAIN_SECTIONS } from '@inkeep/openknowledge-core/settings';
import type { ThisComputersSettingsFileStore } from '@inkeep/openknowledge-server';

export function forgetCloudBrainSettings(
  store: ThisComputersSettingsFileStore,
  server: CloudServer,
) {
  return store.removeSections(DEVICE_BRAIN_SECTIONS, (key) => {
    const brain = parseBrainKey(key);
    return brain?.host === 'cloud' && brain.server === server;
  });
}

export function forgetLocalBrainSettings(
  store: ThisComputersSettingsFileStore,
  brainId: DeviceBrainId,
) {
  const key = brainKey({ host: 'device', brainId });
  return store.removeSections(DEVICE_BRAIN_SECTIONS, (section) => section === key);
}
