import { expect, onTestFinished } from 'vitest';
import { cdp } from 'vitest/browser';

export const CORNER_THEMES = ['light', 'dark'] as const;
export type CornerTheme = (typeof CORNER_THEMES)[number];

export function resolveStyleValue(property: string, value: string) {
  const sample = document.createElement('span');
  sample.style.position = 'fixed';
  sample.style.visibility = 'hidden';
  sample.style.setProperty(property, value);
  document.body.append(sample);
  try {
    return getComputedStyle(sample).getPropertyValue(property);
  } finally {
    sample.remove();
  }
}

export function useCornerTestMedia() {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  return async (theme: CornerTheme, forcedColors: 'none' | 'active' = 'none') => {
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: theme },
        { name: 'forced-colors', value: forcedColors },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ],
    });
    await expect.poll(() => document.documentElement.style.colorScheme).toBe(theme);
    expect(matchMedia('(forced-colors: active)').matches).toBe(forcedColors === 'active');
  };
}
