import { expect } from 'vitest';

export const OVERFLOWING_COMMENT = Array.from(
  { length: 24 },
  (_, index) => `Line ${index + 1} of a comment long enough to scroll inside its box.`,
).join('\n');

function borderedBox(field: Element): Element {
  for (let node = field.parentElement; node !== null; node = node.parentElement) {
    if (Number.parseFloat(getComputedStyle(node).borderRightWidth) > 0) return node;
  }
  throw new Error('The comment field has no bordered box around it');
}

function overlapArea(a: DOMRect, b: DOMRect): number {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return width > 0 && height > 0 ? width * height : 0;
}

export function expectScrollingFieldFillsItsBox(field: Element, controls: Element): void {
  expect(field.scrollHeight).toBeGreaterThan(field.clientHeight);
  const box = borderedBox(field);
  const boxRect = box.getBoundingClientRect();
  const innerRight = boxRect.right - Number.parseFloat(getComputedStyle(box).borderRightWidth);
  const fieldRect = field.getBoundingClientRect();
  expect(Math.abs(fieldRect.right - innerRight)).toBeLessThanOrEqual(0.5);
  const buttons = [...controls.querySelectorAll<HTMLElement>('button')].filter(
    (button) => button.getBoundingClientRect().width > 0,
  );
  expect(buttons.map((button) => button.getAttribute('aria-label'))).toContain('Emoji');
  for (const button of buttons) {
    expect({
      button: button.getAttribute('aria-label') ?? button.textContent,
      overlap: overlapArea(fieldRect, button.getBoundingClientRect()),
    }).toEqual({ button: button.getAttribute('aria-label') ?? button.textContent, overlap: 0 });
  }
}
