import { can } from '@inkeep/openknowledge-core/public-api';
import {
  DEVICE_SETTINGS,
  type DeviceSettingsList,
  type SettingsChange,
} from '@inkeep/openknowledge-core/settings';
import { useState } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';
import type { DeviceSettingsClient } from '@/lib/data/clients/device-settings-client';
import { failureTitle, type SettingsWritePlace } from '@/lib/data/settings-write-notice';
import { toast, toastId } from '@/lib/toast';
import {
  namedSettingEntry,
  type SettingValue,
  settingDefault,
  type WritableSettingValue,
} from './setting-names';
import type { SettingsSnapshot } from './setting-place';
import { useSetting } from './use-setting';

export const BROWSER_CHOICE_KEYS = {
  'graph.urlNodesDocked': 'ok-graph-docked-url-nodes-v1',
  'graph.urlNodesFullscreen': 'ok-graph-fullscreen-url-nodes-v1',
  'graph.skillNodesFullscreen': 'ok-graph-fullscreen-skill-nodes-v1',
  'skills.dockExpanded': 'ok-skills-dock-expanded-v1',
  'skills.dockHeight': 'ok-skills-dock-height-v1',
} as const;

export type DeviceChoiceName = keyof typeof BROWSER_CHOICE_KEYS;

const DEVICE_CHOICE_NAMES = Object.keys(BROWSER_CHOICE_KEYS) as DeviceChoiceName[];

function browserItem(name: DeviceChoiceName) {
  return localItem(BROWSER_CHOICE_KEYS[name], {
    per: 'app',
    because:
      'a window without This Mac settings keeps its own copy, which a desktop window moves into them once',
  });
}

function storedBrowserChoice<N extends DeviceChoiceName>(name: N): SettingValue<N> | undefined {
  const raw = browserItem(name).read();
  if (raw === null) return undefined;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  const definition = DEVICE_SETTINGS.find((entry) => entry.name === name);
  const parsed = definition?.schema.safeParse(
    typeof stored === 'number' ? Math.trunc(stored) : stored,
  );
  return parsed?.success ? (parsed.data as SettingValue<N>) : undefined;
}

function saveBrowserChoice<N extends DeviceChoiceName>(name: N, value: SettingValue<N>): void {
  if (Object.is(value, settingDefault(name))) browserItem(name).remove();
  else browserItem(name).write(JSON.stringify(value));
}

export async function moveBrowserChoicesToDevice(
  client: Pick<DeviceSettingsClient, 'change'>,
  answer: SettingsSnapshot,
): Promise<boolean> {
  const set: Record<string, unknown> = {};
  const settled: DeviceChoiceName[] = [];
  const written: DeviceChoiceName[] = [];
  for (const name of DEVICE_CHOICE_NAMES) {
    if (browserItem(name).read() === null) continue;
    const row = namedSettingEntry(answer, name);
    if (row === undefined) continue;
    if (row.source === 'chosen') {
      settled.push(name);
      continue;
    }
    if (row.source !== 'default' || !can(row.capabilities, 'change')) continue;
    const value = storedBrowserChoice(name);
    if (value === undefined) settled.push(name);
    else {
      set[name] = value;
      written.push(name);
    }
  }
  if (written.length > 0) await client.change({ set } as SettingsChange<DeviceSettingsList>, false);
  for (const name of [...settled, ...written]) browserItem(name).remove();
  return written.length > 0;
}

export function useDeviceChoice<N extends DeviceChoiceName>(
  name: N,
  notice: SettingsWritePlace,
): readonly [SettingValue<N>, (value: SettingValue<N>) => void] {
  const setting = useSetting(name, notice);
  const [browserValue, setBrowserValue] = useState(
    () => storedBrowserChoice(name) ?? settingDefault(name),
  );
  if (!setting.placeAnswered || setting.state === 'not-served')
    return [
      browserValue,
      (value) => {
        setBrowserValue(value);
        saveBrowserChoice(name, value);
      },
    ];
  return [
    setting.value,
    (next) =>
      setting.set(next as WritableSettingValue<N>, {
        onFailed: ({ failure }) => {
          if (failure.kind === 'superseded') return;
          toast.show({
            title: failureTitle(failure),
            tone: 'error',
            id: toastId(`ok-device-choice-${name}`),
            description: notice.setting,
          });
        },
      }),
  ];
}
