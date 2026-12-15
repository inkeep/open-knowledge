import { expect } from 'vitest';
import { userEvent } from 'vitest/browser';

function paintedFocusFeatures(element: HTMLElement) {
  const style = getComputedStyle(element);
  return {
    outline:
      style.outlineStyle === 'none' || Number.parseFloat(style.outlineWidth) === 0
        ? 'none'
        : `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
    border:
      style.borderTopStyle === 'none' || style.borderTopWidth === '0px'
        ? 'none'
        : `${style.borderTopStyle} ${style.borderTopWidth} ${style.borderTopColor}`,
    shadow: style.boxShadow,
  };
}

export async function expectTabReachesEachWithFocusMark(
  controls: readonly HTMLElement[],
): Promise<void> {
  const unfocused = controls.map(paintedFocusFeatures);
  const forcedColors = matchMedia('(forced-colors: active)').matches;
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  for (const [index, control] of controls.entries()) {
    await userEvent.tab();
    expect(document.activeElement).toBe(control);
    expect(control.matches(':focus-visible')).toBe(true);
    const focused = paintedFocusFeatures(control);
    expect(focused, control.textContent ?? '').not.toEqual(unfocused[index]);
    if (forcedColors) {
      expect(unfocused[index]?.outline, control.textContent ?? '').toBe('none');
      expect(focused.outline, control.textContent ?? '').not.toBe('none');
    }
  }
}
