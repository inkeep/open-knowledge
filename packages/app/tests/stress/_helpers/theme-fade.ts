import { generateColorThemesCss } from '@inkeep/openknowledge-core';
import { expect, type Page } from '@playwright/test';

const FADE_DURATION_MS = 200;

const ATTRIBUTE_SELECTABLE_COLOR_THEMES: readonly string[] = [
  ...generateColorThemesCss().matchAll(/^html\[data-color-theme="([^"]+)"\]/gm),
].map(([, id]) => id);

export function runningRootAnimations(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const isTransition = (animation: Animation): animation is CSSTransition =>
      'transitionProperty' in animation;
    return document.documentElement
      .getAnimations({ subtree: false })
      .map((animation) =>
        isTransition(animation) ? animation.transitionProperty : animation.constructor.name,
      );
  });
}

export async function switchColorThemeAndSettleFade(page: Page, colorTheme: string): Promise<void> {
  if (!ATTRIBUTE_SELECTABLE_COLOR_THEMES.includes(colorTheme)) {
    throw new Error(
      `switchColorThemeAndSettleFade cannot apply "${colorTheme}" by writing data-color-theme: the product removes that attribute for default and injects a <style> element for custom and saved themes, so the write would match no stylesheet rule, change no token, start no fade, and this helper would return as a settled switch having changed nothing. It applies: ${ATTRIBUTE_SELECTABLE_COLOR_THEMES.join(', ')}`,
    );
  }
  await page.evaluate((next) => {
    document.documentElement.dataset.colorTheme = next;
  }, colorTheme);
  await expect
    .poll(() => runningRootAnimations(page), {
      message: `switchColorThemeAndSettleFade: the switch to ${colorTheme} left animations still running on :root past the product's ${FADE_DURATION_MS}ms fade, so every color read taken after this point samples a frame of the fade rather than the theme`,
    })
    .toEqual([]);
}
