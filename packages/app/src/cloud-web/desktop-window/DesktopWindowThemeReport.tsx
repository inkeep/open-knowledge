import { useMainOwnedThemeReport } from '@/hooks/use-theme-bridge';

export function DesktopWindowThemeReport() {
  useMainOwnedThemeReport(window.okDesktop);
  return null;
}
