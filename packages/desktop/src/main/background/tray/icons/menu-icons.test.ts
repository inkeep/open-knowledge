import { describe, expect, test } from 'vitest';
import { menuIconFiles, menuToneColor, recolorBitmap } from './menu-icons.ts';

function hueAndSaturation(color: string): { hue: number; saturation: number } {
  const [red, green, blue] = [1, 3, 5].map(
    (at) => Number.parseInt(color.slice(at, at + 2), 16) / 255,
  ) as [number, number, number];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const chroma = max - min;
  const lightness = (max + min) / 2;
  const saturation = chroma === 0 ? 0 : chroma / (1 - Math.abs(2 * lightness - 1));
  if (chroma === 0) return { hue: 0, saturation };
  const sector =
    max === red
      ? ((green - blue) / chroma + 6) % 6
      : max === green
        ? (blue - red) / chroma + 2
        : (red - green) / chroma + 4;
  return { hue: sector * 60, saturation };
}

describe('tray menu icon tones', () => {
  test('a tone recolors every pixel to the tone color, premultiplied by its own alpha', () => {
    const bgra = Buffer.from([10, 20, 30, 255, 200, 200, 200, 128, 0, 0, 0, 0]);
    expect([...recolorBitmap(bgra, '#f08c00')]).toEqual([
      0, 140, 240, 255, 0, 70, 120, 128, 0, 0, 0, 0,
    ]);
    expect([...bgra]).toEqual([10, 20, 30, 255, 200, 200, 200, 128, 0, 0, 0, 0]);
  });

  test('each tone has a light and a dark menu color, and live and healthy share green', () => {
    expect(menuToneColor('active', false)).toBe(menuToneColor('ok', false));
    expect(menuToneColor('active', true)).toBe(menuToneColor('ok', true));
    for (const tone of ['ok', 'syncing', 'warning', 'muted'] as const)
      expect(menuToneColor(tone, false)).not.toBe(menuToneColor(tone, true));
    expect(
      new Set(
        ['ok', 'syncing', 'warning', 'muted'].map((tone) => menuToneColor(tone as 'ok', false)),
      ).size,
    ).toBe(4);
  });

  test('green means healthy or live, blue syncing, orange attention and gray muted, in both menu themes', () => {
    for (const dark of [false, true]) {
      const hue = (tone: 'active' | 'ok' | 'syncing' | 'warning') =>
        hueAndSaturation(menuToneColor(tone, dark)).hue;
      for (const tone of ['active', 'ok'] as const) {
        expect(hue(tone)).toBeGreaterThan(90);
        expect(hue(tone)).toBeLessThan(160);
      }
      expect(hue('syncing')).toBeGreaterThan(195);
      expect(hue('syncing')).toBeLessThan(235);
      expect(hue('warning')).toBeGreaterThan(20);
      expect(hue('warning')).toBeLessThan(50);
      expect(hueAndSaturation(menuToneColor('muted', dark)).saturation).toBeLessThan(0.1);
    }
  });

  test('the icon file follows the menu theme and carries its 2x copy', () => {
    expect(menuIconFiles('folder', false)).toEqual({
      file: 'folder-light.png',
      retina: 'folder-light@2x.png',
    });
    expect(menuIconFiles('agent-claude', true)).toEqual({
      file: 'agent-claude-dark.png',
      retina: 'agent-claude-dark@2x.png',
    });
  });
});
