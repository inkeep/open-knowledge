import {
  DEVICE_SETTINGS,
  type DeviceSettingsList,
  type SettingReading,
  type SettingsChange,
  settingsChangeSchema,
} from '@inkeep/openknowledge-core/settings';
import type { QueryClient } from '@tanstack/react-query';
import { localItem } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_SETTINGS_KEY } from './device-settings';
import { namedSettingEntry, type SettingValue } from './setting-names';
import { SettingsChangeNotSaved } from './setting-place';
import type { DeviceSettingsPlace } from './settings-root';

const name = 'diagnostics.record';
const definitions = DEVICE_SETTINGS.filter((entry) => entry.name === name);
const [definition] = definitions;
const changeSchema = settingsChangeSchema(definitions);
type ProfileAnswer = { readonly settings: { readonly [name]: SettingReading<boolean> } };

export function createBrowserDeviceSettings(queries: QueryClient) {
  const item = localItem(`ok-device-setting-${name}`, {
    per: 'app',
    because: 'this browser profile keeps its device setting across accounts and brains',
  });
  const listeners = new Set<() => void>();
  let unsaved: ProfileAnswer | undefined;
  const held = () => queries.getQueryData<ProfileAnswer>(DEVICE_SETTINGS_KEY);

  function answer(value: boolean, source: SettingReading<boolean>['source']): ProfileAnswer {
    const current = held();
    const previous = current?.settings[name];
    if (current !== undefined && previous?.source === source && previous.value === value)
      return current;
    return {
      settings: {
        [name]: { value, source, capabilities: { change: { allowed: true, reasons: [] } } },
      },
    };
  }

  function read() {
    if (unsaved !== undefined) return unsaved;
    const bytes = item.readOrThrow();
    if (bytes === null) return answer(definition.default, 'default');
    let stored: unknown;
    try {
      stored = JSON.parse(bytes);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return answer(definition.default, 'unusable');
    }
    const parsed = definition.schema.safeParse(stored);
    return parsed.success ? answer(parsed.data, 'chosen') : answer(definition.default, 'unusable');
  }

  function publish(reading: ProfileAnswer): ProfileAnswer {
    if (reading === held()) return reading;
    return queries.setQueryData<ProfileAnswer>(DEVICE_SETTINGS_KEY, reading) as ProfileAnswer;
  }

  function effective() {
    try {
      return publish(read());
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      return held();
    }
  }

  function subscribe(notify: () => void) {
    listeners.add(notify);
    const stop = item.watch(notify);
    return () => {
      listeners.delete(notify);
      stop();
    };
  }

  const place: DeviceSettingsPlace = {
    computer: 'device',
    unavailable: false,
    client: {
      isUnavailable: () => false,
      subscribeAvailability: () => () => {},
      read: async (signal) => {
        signal?.throwIfAborted();
        return read();
      },
      change: async (request: SettingsChange<DeviceSettingsList>) => {
        const change = changeSchema.parse(request);
        const value = change.set?.[name];
        const saved = value === undefined ? item.remove() : item.write(String(value));
        const applied = publish(
          answer(value ?? definition.default, value === undefined ? 'default' : 'chosen'),
        );
        unsaved = saved ? undefined : applied;
        for (const notify of listeners) notify();
        if (!saved)
          throw new SettingsChangeNotSaved(
            applied,
            'Browser storage refused the device setting change.',
          );
        return applied;
      },
    },
  };
  function follow(
    setting: typeof name,
    apply: (entry: SettingReading<SettingValue<typeof name>> | undefined) => void,
  ) {
    const refresh = () => apply(namedSettingEntry(effective(), setting));
    const stop = subscribe(refresh);
    refresh();
    return stop;
  }

  return { place, effective, subscribe, follow };
}

export const browserDeviceSettings = createBrowserDeviceSettings(queryClient);
