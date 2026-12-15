import { APP_SHELL_ORIGIN, type SupportedLocale } from '@inkeep/openknowledge-core';

export type UninstallWindowTheme = 'light' | 'dark';

const UNINSTALL_PAGE_PATH = '/uninstall.html';

export function resolveUninstallWindowTheme(shouldUseDarkColors: boolean): UninstallWindowTheme {
  return shouldUseDarkColors ? 'dark' : 'light';
}

export function noticeCloseIsConfirm(spec: { readonly cancelLabel?: string }): boolean {
  return spec.cancelLabel === undefined;
}

export function uninstallPageUrl(theme: UninstallWindowTheme, locale?: SupportedLocale): string {
  const url = new URL(UNINSTALL_PAGE_PATH, APP_SHELL_ORIGIN);
  url.searchParams.set('theme', theme);
  if (locale !== undefined) url.searchParams.set('locale', locale);
  return url.href;
}
