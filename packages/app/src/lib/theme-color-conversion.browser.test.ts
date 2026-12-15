import { PREVIEW_THEME_TOKENS } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { cssColorToHex } from './css-color-to-hex';
import { THEME_COLOR_PROPERTIES } from './theme-color-properties';

test('converts CSS Color 4 to xterm hex colors with alpha', () => {
  const translucent = 'oklch(0.66 0.18 259 / 0.18)';
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Canvas unavailable');
  context.fillStyle = translucent;
  context.fillRect(0, 0, 1, 1);
  const reference = `#${Array.from(context.getImageData(0, 0, 1, 1).data, (channel) =>
    channel.toString(16).padStart(2, '0'),
  ).join('')}`;

  expect(cssColorToHex('rgb(80 120 255 / 0)', { alpha: true })).toBe('#5078ff00');
  expect(cssColorToHex('rgb(80 120 255 / 0.18)', { alpha: true })).toBe('#5078ff2e');
  expect(cssColorToHex('oklch(1 0 0)', { alpha: true })).toBe('#ffffffff');
  expect(cssColorToHex('oklch(0 0 0)', { alpha: true })).toBe('#000000ff');
  expect(cssColorToHex(translucent, { alpha: true })).toBe(reference);
});

test('the registered theme color tokens accept both preview mode values', () => {
  const invalid = PREVIEW_THEME_TOKENS.filter(
    (token) =>
      THEME_COLOR_PROPERTIES.includes(token.name) &&
      (!CSS.supports('color', token.light) || !CSS.supports('color', token.dark)),
  ).map((token) => token.name);
  expect(invalid).toEqual([]);
});
