import { BASE16_SLOTS, type Base16Scheme, type Base16Slot } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThemePreviewCanvas } from './ThemePreviewCanvas';

function schemeOf(): Base16Scheme {
  const palette = {} as Base16Scheme['palette'];
  for (const [i, slot] of BASE16_SLOTS.entries()) {
    palette[slot] = `#${i.toString(16).repeat(6)}`;
  }
  return { name: 'T', variant: 'dark', palette };
}

function terminalStrip(highlightSlot?: Base16Slot): HTMLElement {
  renderWithI18n(<ThemePreviewCanvas scheme={schemeOf()} highlightSlot={highlightSlot} />);
  const terminal = screen.getByText('$').parentElement;
  if (terminal === null) throw new Error('Terminal swatches are missing');
  return terminal;
}

describe('ThemePreviewCanvas terminal strip', () => {
  test('labels the yellow swatch base0A — the slot that drives ansi-yellow — not base09', () => {
    const terminal = terminalStrip();
    const yellow = terminal.querySelector('[data-slot="base0A"] > span');
    expect(yellow).toBeInstanceOf(HTMLElement);
    expect(getComputedStyle(yellow as HTMLElement).backgroundColor).toBe('rgb(170, 170, 170)');
    expect(terminal.querySelector('[data-slot="base09"]')).toBeNull();
  });

  test('highlighting base0A lights the terminal yellow swatch', () => {
    const terminal = terminalStrip('base0A');
    const yellow = terminal.querySelector('[data-slot="base0A"]');
    const red = terminal.querySelector('[data-slot="base08"]');
    expect(yellow).toBeInstanceOf(HTMLElement);
    expect(red).toBeInstanceOf(HTMLElement);
    expect(getComputedStyle(yellow as HTMLElement).boxShadow).not.toBe('none');
    expect(getComputedStyle(red as HTMLElement).boxShadow).toBe('none');
  });
});
