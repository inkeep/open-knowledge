import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { storageName } from '@inkeep/openknowledge-core/names';
import {
  createSettingsService,
  currentSettingValues,
  DEVICE_BRAIN_SETTINGS,
  namedStoredValues,
  type ReadStoredSettings,
} from '@inkeep/openknowledge-core/settings';
import { localItem } from '@/lib/browser-storage/web-storage';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import type { DeviceBrainSettingsClient } from '@/lib/data/clients/device-brain-settings-client';
import { SettingsChangeNotSaved } from './setting-place';

export function browserDeviceBrainSettings(brain: CloudBrainRef): DeviceBrainSettingsClient {
  const base = ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings;
  const scope = { per: 'brain', brain } as const;
  const item = localItem(base, scope);
  const name = storageName(base, scope);
  if (!item || !name) throw new Error('A browser settings client requires a known brain.');
  const pending = new Map<string, unknown>();
  const load = (): ReadStoredSettings => {
    const bytes = item.readOrThrow();
    let value: unknown = {};
    if (bytes !== null) {
      try {
        value = JSON.parse(bytes);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        value = null;
      }
    }
    const stored =
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Readonly<Record<string, unknown>>)
        : null;
    const record = stored === null ? null : currentSettingValues(DEVICE_BRAIN_SETTINGS, stored);
    if (record !== stored) item.write(JSON.stringify(record));
    const values: Record<string, unknown> = { ...record };
    for (const [key, choice] of pending) {
      if (choice === undefined) delete values[key];
      else values[key] = choice;
    }
    const unusable =
      record !== null
        ? []
        : DEVICE_BRAIN_SETTINGS.map((entry) => entry.name).filter((key) => !pending.has(key));
    return { kind: 'stored', values, unusable };
  };
  const select = (current: ReadStoredSettings, names: readonly string[]): ReadStoredSettings => ({
    kind: 'stored',
    values: namedStoredValues(current.values, names),
    unusable: current.unusable?.filter((key) => names.includes(key)),
  });
  let saved = true;
  const service = createSettingsService({
    settings: DEVICE_BRAIN_SETTINGS,
    store: {
      load: async (names) => select(load(), names),
      apply: async (names, decide, snapshot) => {
        const current = load();
        const requested = decide(namedStoredValues(current.values, names));
        if (requested) {
          for (const [key, choice] of Object.entries(requested.set)) pending.set(key, choice);
          for (const key of requested.reset) pending.set(key, undefined);
        }
        if (pending.size === 0) return { kind: 'unchanged', stored: select(current, snapshot) };
        const next = { ...current.values };
        for (const [key, choice] of pending) {
          if (choice === undefined) delete next[key];
          else next[key] = choice;
        }
        saved = item.write(JSON.stringify(next));
        if (saved) pending.clear();
        return {
          kind: 'stored',
          stored: select(
            {
              kind: 'stored',
              values: next,
              unusable: saved ? [] : current.unusable?.filter((key) => !pending.has(key)),
            },
            snapshot,
          ),
        };
      },
    },
  });
  return {
    isUnavailable: () => false,
    subscribeAvailability: () => () => {},
    subscribe: (notify) => item.watch(notify),
    read: async (signal) => {
      signal?.throwIfAborted();
      return service.read({ canChange: true });
    },
    change: (change) =>
      navigator.locks.request(name, async () => {
        const result = await service.change(change);
        if (result.kind !== 'stored' && result.kind !== 'unchanged')
          throw new Error('Browser settings change refused.');
        if (!saved)
          throw new SettingsChangeNotSaved(
            result.answer,
            'Browser storage refused the settings change.',
          );
        return result.answer;
      }),
  };
}
