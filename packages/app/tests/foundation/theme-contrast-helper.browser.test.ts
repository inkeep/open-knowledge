import { expect, test } from 'vitest';
import { rgba, settleAnimations } from './theme-contrast.test-helper';

test.each([
  { css: '#3e4b59', expected: [62 / 255, 75 / 255, 89 / 255, 1] },
  { css: '#808e80', expected: [128 / 255, 142 / 255, 128 / 255, 1] },
])('contrast measurements preserve hexadecimal $css', ({ css, expected }) => {
  expect(rgba(css)).toEqual(expected);
});

test('contrast measurements accept scientific channels in functional colors', () => {
  expect(rgba('color(srgb 4e-3 5e-2 0.5 / 1)')).toEqual([0.004, 0.05, 0.5, 1]);
});

test('contrast measurements preserve ordinary rendered RGB colors', () => {
  expect(rgba('rgb(62, 75, 89)')).toEqual([62 / 255, 75 / 255, 89 / 255, 1]);
});

test('contrast measurements reject unsupported colors', () => {
  expect(() => rgba('var(--foreground)')).toThrow();
});

test('settling waits out finite transitions and ignores infinite and scroll-driven animations', async () => {
  const box = document.createElement('div');
  box.style.cssText = 'opacity: 0; transition: opacity 120ms linear';
  const spinner = document.createElement('div');
  const scroller = document.createElement('div');
  document.body.append(box, spinner, scroller);
  const loop = spinner.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: 50,
    iterations: Infinity,
  });
  const driven = scroller.animate([{ opacity: 0 }, { opacity: 1 }], {
    timeline: new ScrollTimeline({ source: document.documentElement }),
  });
  try {
    box.getBoundingClientRect();
    box.style.opacity = '1';
    expect(box.getAnimations()).toHaveLength(1);
    expect(Number(getComputedStyle(box).opacity)).toBeLessThan(1);
    await settleAnimations();
    expect(box.getAnimations()).toEqual([]);
    expect(getComputedStyle(box).opacity).toBe('1');
    expect(loop.playState).toBe('running');
    expect(driven.playState).toBe('running');
  } finally {
    loop.cancel();
    driven.cancel();
    box.remove();
    spinner.remove();
    scroller.remove();
  }
});
