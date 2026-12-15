import { E2E_PAGE_MODULES_SOURCE } from '../../src/build/prebuilt-dev-contract.ts';
import type * as PageModules from '../../src/test-utils/e2e-page-modules.ts';
import { expect, servedModuleUrl, test } from './_helpers';

test('painted comment underlines retain their sRGB contrast in both default modes', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const samples = await page.evaluate(async (pageModules) => {
    const { buildAnchorSegments, commentColor }: typeof PageModules = await import(pageModules);
    const root = document.documentElement;
    const originalClass = root.className;
    const surface = document.createElement('div');
    surface.className = 'bg-background';
    const probe = document.createElement('span');
    surface.append(probe);
    document.body.append(surface);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    try {
      return ['light', 'dark'].map((mode) => {
        root.classList.toggle('dark', mode === 'dark');
        root.classList.toggle('light', mode === 'light');
        const segment = buildAnchorSegments([{ id: 'comment', from: 0, to: 1 }])[0];
        probe.style.cssText = segment.style;
        const shadow = getComputedStyle(probe).boxShadow;
        probe.style.backgroundColor = commentColor(0.7);
        const lineColor = getComputedStyle(probe).backgroundColor;
        const background = getComputedStyle(surface).backgroundColor;
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = background;
        context.fillRect(0, 0, 1, 1);
        const backgroundPixels = [...context.getImageData(0, 0, 1, 1).data];
        const backgroundRgb = backgroundPixels.slice(0, 3);
        context.fillStyle = lineColor;
        context.fillRect(0, 0, 1, 1);
        const paintedRgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
        return {
          mode,
          shadow,
          lineColor,
          background,
          backgroundRgb,
          backgroundAlpha: backgroundPixels[3],
          paintedRgb,
        };
      });
    } finally {
      root.className = originalClass;
      surface.remove();
    }
  }, servedModuleUrl(E2E_PAGE_MODULES_SOURCE));
  const luminance = (rgb: number[]) =>
    rgb.reduce((sum, value, index) => {
      const channel = value / 255;
      const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
  for (const sample of samples) {
    expect(sample.backgroundAlpha, JSON.stringify(sample)).toBe(255);
    expect(sample.shadow).toContain(sample.lineColor);
    const [low, high] = [luminance(sample.paintedRgb), luminance(sample.backgroundRgb)].sort(
      (a, b) => a - b,
    );
    expect((high + 0.05) / (low + 0.05), JSON.stringify(sample)).toBeGreaterThanOrEqual(3);
  }
});
