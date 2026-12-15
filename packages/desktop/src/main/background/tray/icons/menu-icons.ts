import { join } from 'node:path';
import type { MenuIcon, MenuTone } from '@inkeep/openknowledge-core/server';
import type { TrayIconFiles } from './select.ts';

const MENU_ICON_THEMES = ['light', 'dark'] as const;

type MenuIconTheme = (typeof MENU_ICON_THEMES)[number];

const MENU_ICON_DIR_NAME = 'tray-menu';

function menuIconFileName(icon: MenuIcon, theme: MenuIconTheme, scale: 1 | 2 = 1): string {
  return `${icon}-${theme}${scale === 2 ? '@2x' : ''}.png`;
}

export function menuIconFiles(icon: MenuIcon, darkMenu: boolean): TrayIconFiles {
  const theme: MenuIconTheme = darkMenu ? 'dark' : 'light';
  return { file: menuIconFileName(icon, theme), retina: menuIconFileName(icon, theme, 2) };
}

export function resolveMenuIconDir(trayIconDir: string): string {
  return join(trayIconDir, '..', MENU_ICON_DIR_NAME);
}

const TONE_COLORS: Record<MenuIconTheme, Record<MenuTone, string>> = {
  light: {
    active: '#28a745',
    ok: '#28a745',
    syncing: '#0a72f5',
    warning: '#f08c00',
    muted: '#8e8e93',
  },
  dark: {
    active: '#32d74b',
    ok: '#32d74b',
    syncing: '#409cff',
    warning: '#ffa63d',
    muted: '#98989d',
  },
};

export function menuToneColor(tone: MenuTone, darkMenu: boolean): string {
  return TONE_COLORS[darkMenu ? 'dark' : 'light'][tone];
}

export function recolorBitmap(bgra: Buffer, color: string): Buffer {
  const red = Number.parseInt(color.slice(1, 3), 16);
  const green = Number.parseInt(color.slice(3, 5), 16);
  const blue = Number.parseInt(color.slice(5, 7), 16);
  const out = Buffer.from(bgra);
  for (let index = 0; index + 3 < out.length; index += 4) {
    const alpha = out[index + 3] ?? 0;
    out[index] = Math.round((blue * alpha) / 255);
    out[index + 1] = Math.round((green * alpha) / 255);
    out[index + 2] = Math.round((red * alpha) / 255);
  }
  return out;
}
