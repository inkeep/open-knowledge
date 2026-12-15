import { type ScanSavedThemesOptions, scanSavedThemes } from './saved-themes-store.ts';

export function scannedThemes(options: ScanSavedThemesOptions = {}) {
  const scan = scanSavedThemes(options);
  if (scan.state !== 'scanned') throw new Error(`saved themes store not listed (${scan.state})`);
  return scan;
}
