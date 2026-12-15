import type { StatusGlyphState, StatusGlyphStyle } from '@inkeep/openknowledge-core/server';

type TaskbarTheme = 'dark' | 'light';

export type TrayIconVariant =
  | {
      readonly theme: TaskbarTheme | 'outline';
      readonly style: StatusGlyphStyle;
      readonly format: 'ico';
      readonly sizes: readonly number[];
    }
  | {
      readonly theme: TaskbarTheme | 'outline';
      readonly style: StatusGlyphStyle;
      readonly format: 'png';
      readonly size: number;
    };

const INK = '#1c1c1c';
const PAPER = '#ffffff';
const WINDOWS_SIZES = [16, 20, 24, 32, 40, 48];

const GLYPH_COLOR_ON_TASKBAR: Record<TaskbarTheme, string> = { dark: PAPER, light: INK };

const windowsVariant = (theme: TaskbarTheme): TrayIconVariant => ({
  theme,
  style: { color: GLYPH_COLOR_ON_TASKBAR[theme] },
  format: 'ico',
  sizes: WINDOWS_SIZES,
});

export const TRAY_ICON_VARIANTS = {
  win32: { dark: windowsVariant('dark'), light: windowsVariant('light') },
  linux: {
    outline: {
      theme: 'outline',
      style: { color: PAPER, outline: { color: INK, width: 7 } },
      format: 'png',
      size: 24,
    },
  },
} as const satisfies {
  readonly win32: Record<TaskbarTheme, TrayIconVariant>;
  readonly linux: { readonly outline: TrayIconVariant };
};

export function trayIconFileName(
  glyph: StatusGlyphState,
  variant: TrayIconVariant,
  scale: 1 | 2 = 1,
): string {
  if (variant.format === 'ico') return `${glyph}-${variant.theme}.ico`;
  return `${glyph}-${variant.theme}${scale === 2 ? '@2x' : ''}.png`;
}
