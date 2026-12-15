import { base16ToTokens, type ColorTheme, defaultThemeTokens } from '@/lib/color-themes';

export type SlotMode = 'light' | 'dark';

export interface PaintTokens {
  readonly chrome: string;
  readonly surface: string;
  readonly bar: string;
  readonly line: string;
  readonly dots: readonly [string, string, string];
}

function paintFromTokens(tokens: Record<string, string>): PaintTokens {
  return {
    chrome: tokens.sidebar,
    surface: tokens.background,
    bar: tokens.primary,
    line: tokens.border,
    dots: [tokens['syntax-string'], tokens['syntax-keyword'], tokens['syntax-atom']],
  };
}

export function paintForTheme(theme: ColorTheme, slotMode: SlotMode): PaintTokens {
  if (!theme.scheme) return paintFromTokens(defaultThemeTokens(slotMode));
  return paintFromTokens(base16ToTokens(theme.scheme));
}
