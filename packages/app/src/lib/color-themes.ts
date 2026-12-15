import { SIDEBAR_BG_DARK, SIDEBAR_BG_LIGHT } from '@inkeep/openknowledge-core/constants/chrome';
import { PREVIEW_THEME_TOKENS } from '@inkeep/openknowledge-core/constants/preview-theme-tokens';
import {
  type SavedThemeScheme,
  savedThemeSchemeToSave,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  type Base16Scheme,
  base16ToTokens,
  isBase16Hex,
  knownVariantOf,
  relativeLuminance,
} from '@inkeep/openknowledge-core/theme/base16';
import { DEFAULT_CUSTOM_SCHEME } from '@inkeep/openknowledge-core/theme/custom-theme';
import {
  type ColorThemeSelection,
  type ColorThemeSelectionInput,
  generateColorThemesCss,
  isDarkTheme,
  resolveColorThemeSelection,
  resolveModePreference,
  resolveThemePlugin,
  THEME_PLUGINS,
  type ThemePlugin,
} from '@inkeep/openknowledge-core/theme/theme-plugins';
import type { LocalSettingsThemeResource } from '@inkeep/openknowledge-core/user-settings-api';
import { settingDefault } from '@/settings/root/setting-names';

export type { Base16Scheme, ColorThemeSelection, ColorThemeSelectionInput };
export {
  base16ToTokens,
  DEFAULT_CUSTOM_SCHEME,
  generateColorThemesCss,
  isDarkTheme as isDarkColorTheme,
  relativeLuminance,
  resolveColorThemeSelection,
  resolveModePreference,
  THEME_PLUGINS as COLOR_THEMES,
};
export type ColorTheme = ThemePlugin;

export function resolveColorTheme(
  id: string | undefined,
  themes: readonly ColorTheme[] = THEME_PLUGINS,
): ColorTheme {
  return themes.find((theme) => theme.id === id) ?? resolveThemePlugin(id);
}

export function colorThemeMode(
  id: string | undefined,
  themes: readonly ColorTheme[] = THEME_PLUGINS,
): 'light' | 'dark' | undefined {
  const kind = resolveColorTheme(id, themes).kind;
  return kind === 'system' ? undefined : kind;
}

export function storedSlotIds(
  appearance: ColorThemeSelectionInput | undefined,
): ColorThemeSelection {
  return {
    light: appearance?.colorThemeLight ?? settingDefault('appearance.colorThemeLight'),
    dark: appearance?.colorThemeDark ?? settingDefault('appearance.colorThemeDark'),
  };
}

export function savedThemeScheme(answered: LocalSettingsThemeResource['scheme']): SavedThemeScheme {
  return { ...savedThemeSchemeToSave(answered), variant: knownVariantOf(answered) };
}

export function savedThemesForAppearance(
  records: readonly LocalSettingsThemeResource[],
): ColorTheme[] {
  return records.map(({ id, scheme: answered }) => {
    const scheme = savedThemeScheme(answered);
    return {
      id,
      label: scheme.name,
      kind: scheme.variant,
      scheme,
      toTokens: () => base16ToTokens(scheme),
    };
  });
}

const PREVIEW_TOKEN_BY_NAME = new Map(PREVIEW_THEME_TOKENS.map((token) => [token.name, token]));

function baseToken(name: string, mode: 'light' | 'dark'): string {
  const token = PREVIEW_TOKEN_BY_NAME.get(name);
  if (!token) throw new Error(`color-themes: ${name} is not a generated base-theme token`);
  return token[mode];
}

export function defaultThemeTokens(mode: 'light' | 'dark'): Record<string, string> {
  return {
    sidebar: mode === 'dark' ? SIDEBAR_BG_DARK : SIDEBAR_BG_LIGHT,
    background: baseToken('--background', mode),
    primary: baseToken('--primary', mode),
    border: baseToken('--border', mode),
    'syntax-string': baseToken('--chart-2', mode),
    'syntax-keyword': baseToken('--chart-4', mode),
    'syntax-atom': baseToken('--chart-3', mode),
  };
}

export function isHexColor(value: unknown): value is string {
  return isBase16Hex(value);
}
