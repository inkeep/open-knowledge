import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, describe, expect, test } from 'vitest';
import { FILE_TREE_OFFLINE_CSS } from './file-tree-offline';

const GLOBALS_CSS = resolve(dirname(fileURLToPath(import.meta.url)), '../globals.css');

const MIN_TEXT_CONTRAST = 4.5;

const THEMES = { light: 0, dark: 1 } as const;
type Theme = keyof typeof THEMES;

type Rgba = readonly [number, number, number, number];

const css = readFileSync(GLOBALS_CSS, 'utf8');

function themeBlocks(header: string): string {
  const lines = css.split('\n');
  const blocks: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (line !== header) continue;
    blocks.push(lines.slice(index + 1, lines.indexOf('}', index)).join('\n'));
  }
  return blocks.join('\n');
}

const THEME_DECLARATIONS = { light: themeBlocks(':root {'), dark: themeBlocks('.dark {') };

function declaration(name: string, theme: Theme): string | undefined {
  const pattern = new RegExp(`^\\s*${name}:\\s*([^;]+);`, 'm');
  const scoped = theme === 'dark' ? pattern.exec(THEME_DECLARATIONS.dark) : null;
  return (scoped ?? pattern.exec(THEME_DECLARATIONS.light))?.[1]?.trim();
}

function resolveToken(value: string, theme: Theme): string {
  const ref = /^var\((--[\w-]+)(?:\s*,\s*(.+))?\)$/.exec(value.trim());
  if (!ref) return value.trim();
  const found = declaration(ref[1], theme);
  if (found === undefined) {
    assert(ref[2], `Expected ${ref[1]} to be declared in globals.css or to carry a fallback`);
    return resolveToken(ref[2], theme);
  }
  return resolveToken(found, theme);
}

function amount(raw: string): number {
  return raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : Number(raw);
}

function srgbEncode(linear: number): number {
  const c = Math.min(1, Math.max(0, linear));
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
}

function oklchToRgba(declaration: string): Rgba {
  const match = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+%?))?\s*\)$/.exec(
    declaration,
  );
  assert(match, `Expected an oklch color, got ${declaration}`);
  const lightness = amount(match[1]);
  const chroma = Number(match[2]);
  const hue = (Number(match[3]) * Math.PI) / 180;
  const alpha = match[4] === undefined ? 1 : amount(match[4]);
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    srgbEncode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    srgbEncode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    srgbEncode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    alpha,
  ];
}

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (i: 0 | 1 | 2) => top[3] * top[i] + (1 - top[3]) * bottom[i];
  return [mix(0), mix(1), mix(2), 1];
}

function layered(layers: readonly string[], theme: Theme): Rgba {
  return layers
    .map((layer) => oklchToRgba(resolveToken(layer, theme)))
    .reduce((bottom, top) => over(top, bottom));
}

const OFFLINE_ROW_SURFACES = {
  rest: ['var(--sidebar)'],
  hover: ['var(--sidebar)', 'var(--sidebar-hover)'],
  selected: ['var(--sidebar)', 'var(--sidebar-accent)'],
} as const;
type OfflineRowSurface = keyof typeof OFFLINE_ROW_SURFACES;

function textColorToRgba(declaration: string): Rgba {
  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(declaration);
  if (!hex) return oklchToRgba(declaration);
  return [Number.parseInt(hex[1], 16), Number.parseInt(hex[2], 16), Number.parseInt(hex[3], 16), 1];
}

function offlineRowTextColor(surface: OfflineRowSurface): string {
  const rule = [...FILE_TREE_OFFLINE_CSS.matchAll(/([^{}]+)\{\s*color:\s*([^;]+);\s*\}/g)].findLast(
    ([, selector]) =>
      (surface === 'hover' || !selector.includes('hover')) &&
      (surface === 'selected' || !selector.includes('data-item-selected')),
  );
  assert(rule, `Expected a text color for ${surface} rows not saved on this device`);
  return rule[2].trim();
}

describe('rows not saved on this device keep readable text', () => {
  test.each(
    (Object.keys(THEMES) as Theme[]).flatMap((theme) =>
      (Object.keys(OFFLINE_ROW_SURFACES) as OfflineRowSurface[]).map(
        (surface) => [theme, surface] as const,
      ),
    ),
  )('clears 4.5:1 on the %s %s sidebar row', (theme, surface) => {
    const background = layered(OFFLINE_ROW_SURFACES[surface], theme);
    const text = over(
      textColorToRgba(resolveToken(offlineRowTextColor(surface), theme)),
      background,
    );
    expect(contrast(text, background)).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });
});
