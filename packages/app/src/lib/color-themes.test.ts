import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE16_SLOTS, SIDEBAR_BG_DARK, SIDEBAR_BG_LIGHT } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  base16ToTokens,
  COLOR_THEMES,
  defaultThemeTokens,
  generateColorThemesCss,
  isDarkColorTheme,
  isHexColor,
  relativeLuminance,
  resolveColorTheme,
  savedThemeScheme,
  savedThemesForAppearance,
  storedSlotIds,
} from './color-themes';

const here = dirname(fileURLToPath(import.meta.url));
const HEX = /^#[0-9a-f]{6}$/;
const NON_STATIC = new Set(['default']);

describe('color-themes registry', () => {
  test('default is first and the only system-kind (non-static) theme', () => {
    expect(COLOR_THEMES[0]?.id).toBe('default');
    expect(COLOR_THEMES[0]?.scheme).toBeUndefined();
    const systemThemes = COLOR_THEMES.filter((t) => t.kind === 'system');
    expect(systemThemes.map((t) => t.id)).toEqual(['default']);
  });

  test('every static theme carries all sixteen base16 slots as 6-digit hex', () => {
    for (const theme of COLOR_THEMES) {
      if (NON_STATIC.has(theme.id)) continue;
      expect(['dark', 'light']).toContain(theme.kind);
      expect(theme.scheme).toBeDefined();
      const palette = theme.scheme?.palette;
      expect(Object.keys(palette ?? {}).sort()).toEqual([...BASE16_SLOTS].sort());
      for (const slot of BASE16_SLOTS) {
        expect(palette?.[slot], `${theme.id}.${slot}`).toMatch(HEX);
      }
    }
  });

  test("a built-in's kind matches its scheme variant", () => {
    for (const theme of COLOR_THEMES) {
      if (NON_STATIC.has(theme.id)) continue;
      expect(theme.kind, theme.id).toBe(theme.scheme?.variant);
    }
  });

  test('ids are unique', () => {
    const ids = COLOR_THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('resolveColorTheme falls back to default for unknown / missing ids', () => {
    expect(resolveColorTheme(undefined).id).toBe('default');
    expect(resolveColorTheme('not-a-theme').id).toBe('default');
    expect(resolveColorTheme('dracula').id).toBe('dracula');
  });

  test('resolveColorTheme remains safe when a caller supplies a partial live registry', () => {
    expect(resolveColorTheme('dracula', [])).toMatchObject({ id: 'dracula', kind: 'dark' });
    expect(resolveColorTheme('not-a-theme', [])).toMatchObject({ id: 'default', kind: 'system' });
  });

  test('isDarkColorTheme is true for dark IDE themes, false for default and light themes', () => {
    expect(isDarkColorTheme('default')).toBe(false);
    expect(isDarkColorTheme(undefined)).toBe(false);
    expect(isDarkColorTheme('catppuccin-frappe')).toBe(true);
    expect(isDarkColorTheme('catppuccin-latte')).toBe(false);
  });
});

describe('base16ToTokens', () => {
  test('emits every token family a theme is expected to repaint', () => {
    const scheme = COLOR_THEMES[1]?.scheme;
    expect(scheme).toBeDefined();
    const tokens = base16ToTokens(scheme as NonNullable<(typeof COLOR_THEMES)[number]['scheme']>);
    for (const required of [
      'background',
      'foreground',
      'card',
      'primary',
      'primary-foreground',
      'muted-foreground',
      'destructive',
      'border',
      'ring',
      'selection-soft',
      'sidebar',
      'sidebar-accent-foreground',
      'chart-1',
      'syntax-keyword',
      'syntax-string',
      'syntax-comment',
      'syntax-bg',
      'link-color',
      'lint-error-color',
      'callout-warning-color',
      'callout-quote-color',
      'ansi-red',
      'ansi-bright-white',
    ]) {
      expect(tokens[required], required).toBeTruthy();
    }
  });

  test('every emitted value is a literal — a theme block can carry no var() indirection', () => {
    for (const theme of COLOR_THEMES) {
      if (!theme.scheme) continue;
      for (const [name, value] of Object.entries(base16ToTokens(theme.scheme))) {
        expect(value, `${theme.id} --${name}`).not.toContain('var(');
      }
    }
  });
});

describe('defaultThemeTokens', () => {
  const SWATCH_TOKENS = [
    'sidebar',
    'background',
    'primary',
    'border',
    'syntax-string',
    'syntax-keyword',
    'syntax-atom',
  ];

  test('resolves every token a swatch reads, with no var() indirection left', () => {
    for (const mode of ['light', 'dark'] as const) {
      const tokens = defaultThemeTokens(mode);
      expect(Object.keys(tokens).sort()).toEqual([...SWATCH_TOKENS].sort());
      for (const [name, value] of Object.entries(tokens)) {
        expect(value, `${mode} ${name}`).toBeTruthy();
        expect(value, `${mode} ${name}`).not.toContain('var(');
      }
    }
  });

  test('light and dark differ on every surface token', () => {
    const light = defaultThemeTokens('light');
    const dark = defaultThemeTokens('dark');
    for (const name of ['sidebar', 'background', 'primary', 'border']) {
      expect(dark[name], name).not.toBe(light[name]);
    }
  });

  test('the default dark theme swatch uses the sidebar rather than the frame color', () => {
    expect(defaultThemeTokens('dark').sidebar).toBe(SIDEBAR_BG_DARK);
  });

  test('the default light theme swatch uses the sidebar rather than the frame color', () => {
    expect(defaultThemeTokens('light').sidebar).toBe(SIDEBAR_BG_LIGHT);
  });
});

describe('generated stylesheet', () => {
  test('color-themes.generated.css is in sync with the registry (run `pnpm run gen:color-themes`)', () => {
    const onDisk = readFileSync(resolve(here, '../color-themes.generated.css'), 'utf8');
    expect(onDisk).toBe(generateColorThemesCss());
  });

  test('emits one attribute-scoped rule per static IDE theme and none for default', () => {
    const css = generateColorThemesCss();
    expect(css).not.toContain('data-color-theme="default"');
    for (const theme of COLOR_THEMES) {
      if (NON_STATIC.has(theme.id)) continue;
      expect(css).toContain(`html[data-color-theme="${theme.id}"] {`);
    }
  });
});

describe('custom theme scheme', () => {
  test('isHexColor accepts #rrggbb only', () => {
    expect(isHexColor('#0f172a')).toBe(true);
    expect(isHexColor('#FFF')).toBe(false);
    expect(isHexColor('0f172a')).toBe(false);
    expect(isHexColor('rebeccapurple')).toBe(false);
    expect(isHexColor(123)).toBe(false);
    expect(isHexColor(undefined)).toBe(false);
  });

  test('relativeLuminance orders black < mid < white', () => {
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 5);
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 5);
    expect(relativeLuminance('#0f172a')).toBeLessThan(0.5);
    expect(relativeLuminance('#f1f5f9')).toBeGreaterThan(0.5);
  });
});

describe('saved theme variant', () => {
  const palette = (background: string, text: string) => ({
    ...Object.fromEntries(BASE16_SLOTS.map((slot) => [slot, '#808080'])),
    base00: background,
    base05: text,
  });
  const record = (variant: string, background: string, text: string) => ({
    schemaVersion: 1 as const,
    id: 'saved-dusk',
    etag: '"dusk"',
    scheme: { name: 'Dusk', variant, palette: palette(background, text) },
  });

  test('a variant this build does not know is read from the palette', () => {
    expect(savedThemeScheme(record('dim', '#101010', '#f0f0f0').scheme).variant).toBe('dark');
    expect(savedThemeScheme(record('dim', '#f0f0f0', '#101010').scheme).variant).toBe('light');
    expect(savedThemesForAppearance([record('dim', '#101010', '#f0f0f0')])).toEqual([
      expect.objectContaining({
        id: 'saved-dusk',
        kind: 'dark',
        scheme: expect.objectContaining({ variant: 'dark' }),
      }),
    ]);
  });

  test('a known variant is kept even when the palette suggests the other one', () => {
    expect(savedThemeScheme(record('light', '#101010', '#f0f0f0').scheme).variant).toBe('light');
  });
});

describe('storedSlotIds', () => {
  test('an unset appearance stores Default in both slots', () => {
    expect(storedSlotIds(undefined)).toEqual({ light: 'default', dark: 'default' });
  });

  test('each slot keeps its own leaf, even an id no palette matches', () => {
    expect(storedSlotIds({ colorThemeLight: 'saved-gone', colorThemeDark: 'dracula' })).toEqual({
      light: 'saved-gone',
      dark: 'dracula',
    });
  });
});
