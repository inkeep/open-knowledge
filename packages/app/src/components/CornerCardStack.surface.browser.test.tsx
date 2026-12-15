import { expect, test } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { rgba, textMeasurement } from '../../tests/foundation/theme-contrast.test-helper';
import {
  CORNER_THEMES,
  resolveStyleValue,
  useCornerTestMedia,
} from './corner-card-rendering.test-helper';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { paneUnit } from './pane-window.test-helper';

const BORDER_SIDES = ['top', 'right', 'bottom', 'left'] as const;
const AA_BODY_CONTRAST = 4.5;

function readSurface(card: Element) {
  const style = getComputedStyle(card);
  return {
    fill: style.backgroundColor,
    shape: style.borderRadius,
    shadow: style.boxShadow,
  };
}

function expectDrawnEdges(card: Element, state: string, tone?: string) {
  const style = getComputedStyle(card);
  for (const side of BORDER_SIDES) {
    const value = style.getPropertyValue(`border-${side}-color`);
    expect(style.getPropertyValue(`border-${side}-style`), `${state} ${side} edge style`).toBe(
      'solid',
    );
    expect(
      Number.parseFloat(style.getPropertyValue(`border-${side}-width`)),
      `${state} ${side} edge width`,
    ).toBeGreaterThan(0);
    expect(rgba(value)[3], `${state} ${side} edge alpha`).toBeGreaterThan(0);
    if (tone !== undefined) {
      expect(rgba(value), `${state} ${side} edge tone`).toEqual(rgba(tone));
    }
  }
}

test('the corner card shares the floating card surface in both themes', async () => {
  const setMedia = useCornerTestMedia();
  await openCornerWindow({ feedback: true, themeProvider: true });
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const feedback = stack.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(feedback).toBeVisible();
  const editorPane = paneUnit('editor').querySelector('[data-slot="pane-card"]');
  if (editorPane === null) throw new Error('The editor pane has no rendered surface');
  await expect.element(editorPane).toBeVisible();

  async function expectSharedSurface(card: Locator, name: string, edge: string, body?: Locator) {
    await expect.element(card).toBeVisible();
    if (body !== undefined) await expect.element(body).toBeVisible();
    for (const theme of CORNER_THEMES) {
      await setMedia(theme);
      const reference = readSurface(feedback.element());
      expect(rgba(reference.fill)[3], `${theme} opaque fill`).toBe(1);
      expect(reference.fill).toBe(resolveStyleValue('background-color', 'var(--card)'));
      expect(reference.shape).toBe(resolveStyleValue('border-radius', 'var(--radius-lg)'));
      expect(reference.shadow).not.toBe('none');
      expect(reference.shadow).toBe(getComputedStyle(editorPane).boxShadow);
      const state = `${theme} ${name}`;
      expect(readSurface(card.element()), state).toEqual(reference);
      expectDrawnEdges(card.element(), state, resolveStyleValue('color', edge));
      if (body !== undefined)
        expect(
          textMeasurement(body.element()).ratio,
          `${state} body contrast`,
        ).toBeGreaterThanOrEqual(AA_BODY_CONTRAST);
      await setMedia(theme, 'active');
      expectDrawnEdges(card.element(), `${state} forced colors`);
      await setMedia(theme);
    }
  }

  await expectSharedSurface(feedback, 'feedback', 'var(--border)');
});
