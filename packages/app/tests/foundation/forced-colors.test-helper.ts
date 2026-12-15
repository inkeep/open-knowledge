import { screen } from '@testing-library/react';
import { expect, onTestFinished, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { fillContrast, rgba, textMeasurement } from './theme-contrast.test-helper';

const ROW = '[role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

function inRow(text: string) {
  const element = screen.getAllByText(text).find((match) => match.closest(ROW) !== null);
  if (element === undefined) throw new Error(`${text} is not inside a list row`);
  return element;
}

export function row(label: string) {
  const item = inRow(label).closest<HTMLElement>(ROW);
  if (item === null) throw new Error(`${label} is not inside a list row`);
  return item;
}

export async function highlight(label: string) {
  await userEvent.hover(row(label));
  await vi.waitFor(() => {
    expect(row(label).matches('[data-selected="true"], [data-highlighted]')).toBe(true);
    textMeasurement(inRow(label));
  });
}

export const fill = (text: string) => textMeasurement(inRow(text)).background;

export async function emulateForcedColors(scheme: 'light' | 'dark') {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'forced-colors', value: 'active' },
      { name: 'prefers-color-scheme', value: scheme },
    ],
  });
  expect(matchMedia('(forced-colors: active)').matches).toBe(true);
  document.documentElement.classList.toggle('dark', scheme === 'dark');
}

export function expectReadable(texts: string[], label: string) {
  for (const text of texts)
    expect(textMeasurement(inRow(text)).ratio, `${label}: ${text}`).toBeGreaterThanOrEqual(4.5);
}

export function expectIconsVisible(label: string, context: string) {
  const background = fill(label);
  const paints = [...row(label).querySelectorAll('svg')].flatMap((icon) => {
    const style = getComputedStyle(icon);
    return [style.stroke, style.fill]
      .filter((paint) => paint !== 'none')
      .map((paint) => rgba(paint).slice(0, 3));
  });
  expect(paints.length, `${context}: icons`).toBeGreaterThan(0);
  for (const paint of paints)
    expect(fillContrast(paint, background), `${context}: icon`).toBeGreaterThanOrEqual(3);
}
