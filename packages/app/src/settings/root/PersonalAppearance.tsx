import { useTheme } from 'next-themes';
import {
  COLOR_THEMES,
  colorThemeMode,
  resolveColorThemeSelection,
  resolveModePreference,
  savedThemesForAppearance,
} from '@/lib/color-themes';
import { useThemeColorTransitions } from '@/lib/theme-color-transitions';
import { useApplyConfigColorTheme } from '@/lib/use-apply-config-color-theme';
import { useApplyConfigLanguage } from '@/lib/use-apply-config-language';
import { useApplyConfigTheme } from '@/lib/use-apply-config-theme';
import { usePersonalConnection } from './personal-connection';
import { useSetting } from './use-setting';

export function PersonalAppearance() {
  const { followsBrowser, savedThemesInUse } = usePersonalConnection();
  const theme = useSetting('appearance.theme');
  const language = useSetting('appearance.language');
  const light = useSetting('appearance.colorThemeLight');
  const dark = useSetting('appearance.colorThemeDark');
  const { systemTheme } = useTheme();
  const themes = [...COLOR_THEMES, ...savedThemesForAppearance(savedThemesInUse)];
  const modePreference = followsBrowser ? theme.value : theme.entry?.value;
  const selection = resolveColorThemeSelection(
    { colorThemeLight: light.value, colorThemeDark: dark.value },
    themes,
  );
  const slotMode = resolveModePreference(modePreference, systemTheme === 'dark');
  const ready =
    light.entry !== undefined &&
    dark.entry !== undefined &&
    (light.answeredEntry?.value === light.value || themes.some(({ id }) => id === light.value)) &&
    (dark.answeredEntry?.value === dark.value || themes.some(({ id }) => id === dark.value));
  useApplyConfigTheme(
    ready ? (colorThemeMode(selection[slotMode], themes) ?? modePreference) : undefined,
  );
  useApplyConfigColorTheme({ selection, modePreference, slotMode, themes, ready });
  useThemeColorTransitions(followsBrowser || ready || light.readFailed || dark.readFailed);
  useApplyConfigLanguage({
    preference: followsBrowser ? language.value : language.entry?.value,
    userConfigSynced: followsBrowser || language.entry !== undefined,
  });
  return null;
}
