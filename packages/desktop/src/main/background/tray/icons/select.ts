import { join } from 'node:path';
import type { StatusGlyphState } from '@inkeep/openknowledge-core/server';
import { TRAY_ICON_VARIANTS, trayIconFileName } from './variants.ts';

export interface TrayIconFiles {
  readonly file: string;
  readonly retina: string | null;
}

export function resolveTrayIconDir(deps: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly mainDir: string;
}): string {
  if (deps.isPackaged) return join(deps.resourcesPath, 'tray');
  return join(deps.mainDir, '..', '..', 'resources', 'tray');
}

export function trayIconFiles(
  glyph: StatusGlyphState,
  platform: NodeJS.Platform,
  darkTaskbar: boolean,
): TrayIconFiles {
  if (platform === 'win32') {
    const variant = TRAY_ICON_VARIANTS.win32[darkTaskbar ? 'dark' : 'light'];
    return { file: trayIconFileName(glyph, variant), retina: null };
  }
  const { outline } = TRAY_ICON_VARIANTS.linux;
  return {
    file: trayIconFileName(glyph, outline),
    retina: trayIconFileName(glyph, outline, 2),
  };
}
