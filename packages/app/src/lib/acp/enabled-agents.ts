import { settingDefault } from '@/settings/root/setting-names';
import { heldSettingEntry } from '@/settings/root/setting-reader';
import { useSettingValue } from '@/settings/root/use-setting';

export type EnabledOverrides = Readonly<Record<string, boolean>>;

export function inAppEnabledKey(source: string, id: string): string {
  return `in-app:${source}:${id}`;
}

export function terminalEnabledKey(cli: string): string {
  return `terminal:${cli}`;
}

export function desktopEnabledKey(targetId: string): string {
  return `desktop:${targetId}`;
}

export function resolveEnabled(override: boolean | undefined, fallback: boolean): boolean {
  return override ?? fallback;
}

export function getEnabledOverrides(): EnabledOverrides {
  return heldSettingEntry('agents.inMenus', null)?.value ?? settingDefault('agents.inMenus');
}

export function useEnabledOverrides(): EnabledOverrides {
  return useSettingValue('agents.inMenus');
}
