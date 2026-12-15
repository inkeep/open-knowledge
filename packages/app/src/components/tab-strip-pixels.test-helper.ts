import { page } from 'vitest/browser';

export async function tabStripEdgePixels(strip: HTMLElement) {
  const png = await page.screenshot({ element: strip, scale: 'css', save: false });
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  const context = new OffscreenCanvas(image.naturalWidth, 1).getContext('2d');
  if (!context) throw new Error('Could not read tab strip pixels');
  context.drawImage(image, 0, 0);
  const { data, width } = context.getImageData(0, 0, image.naturalWidth, 1);
  return {
    left: (inset: number) => data[inset * 4],
    right: (inset: number) => data[(width - 1 - inset) * 4],
  };
}
