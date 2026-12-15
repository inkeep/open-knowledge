import { parseSavedThemeId } from '@inkeep/openknowledge-core/theme/theme-plugins';
import {
  COLOR_THEMES,
  type ColorTheme,
  type ColorThemeSelectionInput,
  storedSlotIds,
} from '@/lib/color-themes';
import { type PaintTokens, paintForTheme, type SlotMode } from '@/lib/theme-paint';
import type { ThemePreference } from '@/lib/use-apply-config-theme';

export type SavedThemeListing = 'listed' | 'loading' | 'unlisted';

export type SlotPalette =
  | { readonly status: 'pending' }
  | { readonly status: 'ready'; readonly theme: ColorTheme }
  | { readonly status: 'unlisted'; readonly stem: string }
  | { readonly status: 'unresolved'; readonly stem: string | null };

export type ModeCardArt =
  | { readonly kind: 'single'; readonly paint: PaintTokens | null }
  | {
      readonly kind: 'split';
      readonly light: PaintTokens | null;
      readonly dark: PaintTokens | null;
    };

export interface ModeCardModel {
  readonly art: ModeCardArt;
  readonly caption: string | null;
  readonly description: string | null;
  readonly notices: readonly string[];
}

export type ModeCards = Readonly<Record<ThemePreference, ModeCardModel>>;

export interface ModeCardCopy {
  readonly defaultName: string;
  unresolved(stem: string | null): string;
  split(light: string, dark: string): string;
  splitSpoken(light: string, dark: string): string;
}

export interface SlotInput {
  readonly appearance: ColorThemeSelectionInput | undefined;
  readonly themes: readonly ColorTheme[];
  readonly savedThemes: SavedThemeListing;
}

const DEFAULT_THEME = COLOR_THEMES[0];

export function resolveSlotPalette(slot: SlotMode, input: SlotInput): SlotPalette {
  const id = storedSlotIds(input.appearance)[slot];
  const theme = input.themes.find((candidate) => candidate.id === id);
  if (theme) return { status: 'ready', theme };
  const saved = parseSavedThemeId(id);
  if (!saved.ok) return { status: 'unresolved', stem: null };
  switch (input.savedThemes) {
    case 'loading':
      return { status: 'pending' };
    case 'unlisted':
      return { status: 'unlisted', stem: saved.stem };
    case 'listed':
      return { status: 'unresolved', stem: saved.stem };
    default: {
      const unreachable: never = input.savedThemes;
      return unreachable;
    }
  }
}

interface SlotName {
  readonly caption: string;
  readonly description: string;
}

interface NamedSlot {
  readonly paint: PaintTokens | null;
  readonly name: SlotName | null;
  readonly notice: string | null;
}

interface CardContext {
  readonly copy: ModeCardCopy;
}

function themeName(theme: ColorTheme, copy: ModeCardCopy): string {
  return theme.id === DEFAULT_THEME.id ? copy.defaultName : theme.label;
}

function nameSlot(slot: SlotMode, palette: SlotPalette, context: CardContext): NamedSlot {
  const { copy } = context;
  switch (palette.status) {
    case 'pending':
      return { paint: null, name: null, notice: null };
    case 'ready': {
      const name = themeName(palette.theme, copy);
      return {
        paint: paintForTheme(palette.theme, slot),
        name: { caption: name, description: name },
        notice: null,
      };
    }
    case 'unlisted':
      return {
        paint: null,
        name: { caption: palette.stem, description: palette.stem },
        notice: null,
      };
    case 'unresolved': {
      const notice = copy.unresolved(palette.stem);
      return {
        paint: paintForTheme(DEFAULT_THEME, slot),
        name: { caption: copy.defaultName, description: notice },
        notice,
      };
    }
    default: {
      const unreachable: never = palette;
      return unreachable;
    }
  }
}

function noticesOf(...slots: readonly NamedSlot[]): readonly string[] {
  return [...new Set(slots.flatMap((slot) => (slot.notice === null ? [] : [slot.notice])))];
}

function systemCard(light: NamedSlot, dark: NamedSlot, copy: ModeCardCopy): ModeCardModel {
  const art: ModeCardArt = { kind: 'split', light: light.paint, dark: dark.paint };
  if (light.name === null || dark.name === null) {
    return { art, caption: null, description: null, notices: [] };
  }
  return {
    art,
    caption: copy.split(light.name.caption, dark.name.caption),
    description: copy.splitSpoken(light.name.description, dark.name.description),
    notices: noticesOf(light, dark),
  };
}

function singleCard(named: NamedSlot): ModeCardModel {
  return {
    art: { kind: 'single', paint: named.paint },
    caption: named.name?.caption ?? null,
    description: named.name?.description ?? null,
    notices: noticesOf(named),
  };
}

export function buildModeCards(
  slots: { readonly light: SlotPalette; readonly dark: SlotPalette },
  context: CardContext,
): ModeCards {
  const light = nameSlot('light', slots.light, context);
  const dark = nameSlot('dark', slots.dark, context);
  return {
    system: systemCard(light, dark, context.copy),
    light: singleCard(light),
    dark: singleCard(dark),
  };
}
