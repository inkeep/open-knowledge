import { renderThemeBlock } from '@inkeep/openknowledge-core/theme/theme-plugins';
import { useEffect } from 'react';
import { localItem } from './browser-storage/web-storage';
import {
  base16ToTokens,
  COLOR_THEMES,
  type ColorTheme,
  type ColorThemeSelection,
  colorThemeMode,
  resolveColorTheme,
} from './color-themes';
import { narrowThemePreference } from './use-apply-config-theme';

export const COLOR_THEME_PAIR_STORAGE_KEY = 'ok-color-theme-pair-v1';

const colorThemePairItem = localItem(COLOR_THEME_PAIR_STORAGE_KEY, {
  per: 'app',
  because:
    'the pre-paint script prepaint/app-prepaint.js reads this unscoped name before the window knows its brain or account',
});

export const COLOR_THEME_ATTRIBUTE = 'data-color-theme';

export const SAVED_THEME_STYLE_ID = 'ok-saved-theme';

interface CachedSlot {
  id: string;
  dark: boolean;
  css?: string;
}

export interface ApplyColorThemeInput {
  selection: ColorThemeSelection;
  modePreference: 'light' | 'dark' | 'system' | undefined;
  slotMode: 'light' | 'dark';
  themes?: readonly ColorTheme[];
  ready?: boolean;
}

function savedThemeCss(theme: ColorTheme): string | undefined {
  if (!theme.scheme) return undefined;
  return renderThemeBlock(
    `html[${COLOR_THEME_ATTRIBUTE}]`,
    theme.scheme.variant,
    base16ToTokens(theme.scheme),
  );
}

function upsertSavedThemeStyle(css: string): void {
  let style = document.getElementById(SAVED_THEME_STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = SAVED_THEME_STYLE_ID;
    document.head.appendChild(style);
  }
  if (style.textContent !== css) style.textContent = css;
}

function removeSavedThemeStyle(): void {
  document.getElementById(SAVED_THEME_STYLE_ID)?.remove();
}

function cachedSlot(theme: ColorTheme, slot: 'light' | 'dark'): CachedSlot {
  const { id, kind } = theme;
  const dark = (kind === 'system' ? slot : kind) === 'dark';
  const css = COLOR_THEMES.some((builtIn) => builtIn.id === id) ? undefined : savedThemeCss(theme);
  return css ? { id, dark, css } : { id, dark };
}

function paintColorTheme(id: string, css: string | undefined): void {
  const root = document.documentElement;

  if (id === 'default') {
    root.removeAttribute(COLOR_THEME_ATTRIBUTE);
  } else {
    root.setAttribute(COLOR_THEME_ATTRIBUTE, id);
  }

  if (css) upsertSavedThemeStyle(css);
  else removeSavedThemeStyle();
}

export function applyColorThemeToDom(input: ApplyColorThemeInput): 'light' | 'dark' | undefined {
  if (typeof document === 'undefined') return undefined;
  const { selection, modePreference, slotMode, themes = COLOR_THEMES } = input;
  const light = cachedSlot(resolveColorTheme(selection.light, themes), 'light');
  const dark = cachedSlot(resolveColorTheme(selection.dark, themes), 'dark');
  const active = slotMode === 'dark' ? dark : light;
  paintColorTheme(active.id, active.css);

  if (light.id === 'default' && dark.id === 'default') {
    colorThemePairItem.remove();
  } else {
    colorThemePairItem.write(
      JSON.stringify({ pref: narrowThemePreference(modePreference), light, dark }),
    );
  }
  return colorThemeMode(active.id, themes);
}

export function useApplyConfigColorTheme(input: ApplyColorThemeInput): void {
  const { selection, modePreference, slotMode, themes, ready = true } = input;
  const { light, dark } = selection;
  useEffect(() => {
    if (!ready) return;
    applyColorThemeToDom({ selection: { light, dark }, modePreference, slotMode, themes });
  }, [light, dark, modePreference, slotMode, themes, ready]);
}
