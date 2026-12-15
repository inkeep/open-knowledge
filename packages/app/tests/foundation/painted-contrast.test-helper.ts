import { page } from 'vitest/browser';
import { fillContrast } from './theme-contrast.test-helper';

export async function markContrast(slot: HTMLElement, textRange?: Range) {
  const turning = slot
    .getAnimations({ subtree: true })
    .filter((animation) => animation.effect?.getComputedTiming().iterations === Infinity);
  for (const animation of turning) {
    animation.pause();
    animation.currentTime = 0;
  }
  const image = new Image();
  try {
    await new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted)));
    image.src = `data:image/png;base64,${await page.screenshot({ element: slot, scale: 'css', save: false })}`;
  } finally {
    for (const animation of turning) animation.play();
  }
  await image.decode();
  const context = new OffscreenCanvas(image.naturalWidth, image.naturalHeight).getContext('2d');
  if (!context) throw new Error('Cannot read the painted status mark');
  context.drawImage(image, 0, 0);
  const bounds = slot.getBoundingClientRect();
  const crop = textRange?.getBoundingClientRect();
  const {
    data: pixels,
    width,
    height,
  } = crop
    ? context.getImageData(
        Math.round(crop.left - bounds.left),
        Math.round(crop.top - bounds.top),
        Math.round(crop.width),
        Math.round(crop.height),
      )
    : context.getImageData(0, 0, image.naturalWidth, image.naturalHeight);
  const color = (x: number, y: number) =>
    Array.from(
      pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 3),
      (channel) => channel / 255,
    );
  const bg = color(1, textRange ? 0 : Math.floor(height / 2));
  let contrast = 1;
  for (let y = 4; y < height - 4; y++)
    for (let x = 4; x < width - 4; x++)
      contrast = Math.max(contrast, fillContrast(bg, color(x, y)));
  return contrast;
}
