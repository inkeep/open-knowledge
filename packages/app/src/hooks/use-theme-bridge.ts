import { useEffect } from 'react';
import { subscribeColorThemeEpoch } from '@/lib/color-theme-epoch';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { resolveTokenHex } from '@/lib/resolve-token-hex';
import { themeColorTransitionsActive } from '@/lib/theme-color-transitions';
import type { ThemePreference } from '@/lib/use-apply-config-theme';

function readChromeColors(): { bg: string; symbol: string } | undefined {
  if (typeof document === 'undefined') return undefined;
  try {
    const bg = resolveTokenHex('--desk');
    const symbol = resolveTokenHex('--sidebar-foreground');
    if (!bg || !symbol) return undefined;
    return { bg, symbol };
  } catch {
    return undefined;
  }
}

const MAIN_OWNED = 'main-owned';

export function useThemeBridge(
  bridge: OkDesktopBridge | undefined,
  themeValue: ThemePreference | undefined,
  colorThemeKey?: string,
): void {
  useThemeSourceSync(bridge, themeValue, colorThemeKey);
}

export function useMainOwnedThemeReport(bridge: OkDesktopBridge | undefined): void {
  useThemeSourceSync(bridge, MAIN_OWNED, undefined);
}

export function useWindowOnlyThemeReport(bridge: OkDesktopBridge | undefined): void {
  useThemeSourceSync(bridge, MAIN_OWNED, undefined, false);
}

function useThemeSourceSync(
  bridge: OkDesktopBridge | undefined,
  themeValue: ThemePreference | typeof MAIN_OWNED | undefined,
  colorThemeKey: string | undefined,
  reportChrome = true,
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: colorThemeKey requests a fresh settled report for same-mode palette changes
  useEffect(() => {
    if (
      themeValue !== MAIN_OWNED &&
      themeValue !== 'light' &&
      themeValue !== 'dark' &&
      themeValue !== 'system'
    )
      return;
    if (!bridge) return;
    let cancelled = false;
    let applied = false;
    let reported: string | undefined;
    const mql = window.matchMedia('(prefers-reduced-transparency: reduce)');
    const signalSettledTheme = () => {
      if (cancelled || !applied || themeColorTransitionsActive()) return;
      const payload = reportChrome
        ? { reducedTransparency: mql.matches, chrome: readChromeColors() }
        : { reducedTransparency: mql.matches };
      const signature = JSON.stringify(payload);
      if (signature === reported) return;
      bridge.signalThemeApplied(payload);
      reported = signature;
    };
    const unsubscribe = subscribeColorThemeEpoch(signalSettledTheme);
    mql.addEventListener('change', signalSettledTheme);
    const settle = () => {
      if (cancelled) return;
      applied = true;
      signalSettledTheme();
    };
    settle();
    return () => {
      cancelled = true;
      unsubscribe();
      mql.removeEventListener('change', signalSettledTheme);
    };
  }, [bridge, colorThemeKey, reportChrome, themeValue]);
}
