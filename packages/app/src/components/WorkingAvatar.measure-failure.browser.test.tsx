import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { WorkingAvatar } from './WorkingAvatar';
import { FALLBACK_SKIN_PATH, FALLBACK_STROKE_WIDTH } from './working-avatar-shapes';

test('falls back to the static pose where SVG paths cannot be measured', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  expect(matchMedia('(prefers-reduced-motion: no-preference)').matches).toBe(true);
  const measure = vi.spyOn(SVGPathElement.prototype, 'getPointAtLength').mockImplementation(() => {
    throw new DOMException('SVG path measurement is unavailable', 'InvalidStateError');
  });
  onTestFinished(() => {
    measure.mockRestore();
  });

  const { container } = render(<WorkingAvatar status="Sharpening a sentence" testId="working" />);

  expect(measure).toHaveBeenCalled();
  const skin = container.querySelector('svg path');
  expect(skin?.getAttribute('d')).toBe(FALLBACK_SKIN_PATH);
  expect(Number(skin?.getAttribute('stroke-width'))).toBeCloseTo(FALLBACK_STROKE_WIDTH, 2);
});
