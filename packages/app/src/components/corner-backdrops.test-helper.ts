import { expect } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { rgba } from '../../tests/foundation/theme-contrast.test-helper';
import { BRAIN_NOTE_TEXT } from './brain-window.test-helper';
import type { CornerTheme, useCornerTestMedia } from './corner-card-rendering.test-helper';
import { CORNER_CHAT_THREAD, openCornerWindow } from './corner-stack-window.test-helper';
import { paneButton, paneUnit } from './pane-window.test-helper';

function cardInterior(card: Element) {
  const bounds = card.getBoundingClientRect();
  const style = getComputedStyle(card);
  const inset = Math.ceil(
    Math.max(
      ...style.borderRadius.split(' ').map(Number.parseFloat),
      Number.parseFloat(style.borderTopWidth),
    ),
  );
  const left = Math.ceil(bounds.left + inset);
  const top = Math.ceil(bounds.top + inset);
  const right = Math.floor(bounds.right - inset);
  const bottom = Math.floor(bounds.bottom - inset);
  return { left, top, right, bottom };
}

async function capture(card: Element, clip: ReturnType<typeof cardInterior>) {
  const frame = window.frameElement;
  if (frame === null) throw new Error('The browser test frame has no viewport');
  const frameBounds = frame.getBoundingClientRect();
  const width = clip.right - clip.left;
  const height = clip.bottom - clip.top;
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  const x = frameBounds.left + window.parent.scrollX + clip.left;
  const y = frameBounds.top + window.parent.scrollY + clip.top;
  expect(x, 'Capture starts inside the viewport').toBeGreaterThanOrEqual(window.parent.scrollX);
  expect(y, 'Capture starts inside the viewport').toBeGreaterThanOrEqual(window.parent.scrollY);
  expect(x + width, 'Capture fits inside the viewport').toBeLessThanOrEqual(
    window.parent.scrollX + window.parent.innerWidth,
  );
  expect(y + height, 'Capture fits inside the viewport').toBeLessThanOrEqual(
    window.parent.scrollY + window.parent.innerHeight,
  );
  const viewport = [innerWidth, innerHeight, scrollX, scrollY];
  const { data } = await cdp().send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    clip: { x, y, width, height, scale: 1 },
  });
  expect([innerWidth, innerHeight, scrollX, scrollY], 'Capture preserves the viewport').toEqual(
    viewport,
  );
  expect(cardInterior(card), 'Capture preserves the card layout').toEqual(clip);
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  try {
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    if (context === null) throw new Error('Chromium could not decode the screenshot');
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  } finally {
    bitmap.close();
  }
}

function samePixel(a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) {
  return a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3];
}

function paintsItself(element: Element) {
  if (!(element instanceof HTMLElement)) return true;
  if (element.matches('input, textarea, select, button, img, canvas, video')) return true;
  if (
    [...element.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
    )
  ) {
    return true;
  }
  const style = getComputedStyle(element);
  return (
    rgba(style.backgroundColor)[3] > 0 ||
    style.backgroundImage !== 'none' ||
    style.boxShadow !== 'none' ||
    style.outlineStyle !== 'none' ||
    [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
      .map(Number.parseFloat)
      .some((width) => width > 0)
  );
}

function flatFillBand(card: Element, clip: ReturnType<typeof cardInterior>) {
  const margin = 2;
  const painted = [...card.querySelectorAll('*')]
    .filter(paintsItself)
    .map((element) => element.getBoundingClientRect())
    .filter((rect) => rect.width > 0 && rect.height > 0);
  const fillRight = card.getBoundingClientRect().left + card.clientLeft + card.clientWidth;
  const width = clip.right - clip.left;
  const band: number[] = [];
  for (let y = clip.top; y < clip.bottom; y++) {
    for (let x = clip.left; x < Math.min(clip.right, Math.floor(fillRight)); x++) {
      const nearPaint = painted.some(
        (rect) =>
          x + 1 > rect.left - margin &&
          x < rect.right + margin &&
          y + 1 > rect.top - margin &&
          y < rect.bottom + margin,
      );
      if (!nearPaint) band.push(((y - clip.top) * width + (x - clip.left)) * 4);
    }
  }
  return band;
}

interface BackdropSample {
  readonly paint: Uint8ClampedArray;
  readonly backdrop: Uint8ClampedArray;
}

function largestChannelDifference(a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) {
  return Math.max(
    Math.abs(a[i] - b[i]),
    Math.abs(a[i + 1] - b[i + 1]),
    Math.abs(a[i + 2] - b[i + 2]),
    Math.abs(a[i + 3] - b[i + 3]),
  );
}

function pixelPosition(i: number, clip: ReturnType<typeof cardInterior>) {
  const pixel = i / 4;
  const width = clip.right - clip.left;
  return `(${clip.left + (pixel % width)}, ${clip.top + Math.floor(pixel / width)})`;
}

function expectBackdropMasked(
  a: BackdropSample,
  b: BackdropSample,
  band: readonly number[],
  clip: ReturnType<typeof cardInterior>,
  label: string,
) {
  const length = (clip.right - clip.left) * (clip.bottom - clip.top) * 4;
  for (const image of [a.paint, b.paint, a.backdrop, b.backdrop]) expect(image.length).toBe(length);
  let backdropChanged = 0;
  let largest = 0;
  const masked: string[] = [];
  for (const i of band) {
    if (samePixel(a.backdrop, b.backdrop, i)) continue;
    backdropChanged++;
    if (samePixel(a.paint, b.paint, i)) continue;
    largest = Math.max(largest, largestChannelDifference(a.paint, b.paint, i));
    masked.push(pixelPosition(i, clip));
  }
  expect(backdropChanged, `${label} has different pixels behind the card's fill`).toBeGreaterThan(
    0,
  );
  expect(
    masked.length,
    `${label} shows through the card's fill at ${masked.slice(0, 20).join(' ')} (largest channel difference ${largest} of 255 over ${backdropChanged} changed backdrop pixels)`,
  ).toBe(0);
}

export async function expectFeedbackMasksBackdrops(
  theme: CornerTheme,
  setMedia: ReturnType<typeof useCornerTestMedia>,
) {
  await openCornerWindow({
    feedback: true,
    terminal: true,
    thread: CORNER_CHAT_THREAD,
    themeProvider: true,
  });
  await setMedia(theme);
  await page.getByRole('treeitem', { name: 'note-0.md', exact: true }).click();
  const note = page.getByText(BRAIN_NOTE_TEXT, { exact: true });
  await expect.element(note).toBeVisible();
  await page.getByRole('button', { name: /^Hide Files \(/ }).click();
  await expect
    .element(page.getByRole('button', { name: /^Show Files \(/ }))
    .toHaveAttribute('aria-expanded', 'false');
  const stack = page.getByRole('region', { name: 'Updates and feedback', exact: true });
  const feedback = stack.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(feedback).toBeVisible();
  const card = feedback.element();
  const corner = stack.element();
  if (!(corner instanceof HTMLElement)) throw new Error('The corner is not an HTML element');
  await document.fonts.ready;
  const clip = cardInterior(card);
  const band = flatFillBand(card, clip);
  expect(band.length, 'The card has a flat fill band').toBeGreaterThan(0);

  async function captureOver(pane: 'editor' | 'terminal' | 'agents'): Promise<BackdropSample> {
    const backdrop = paneUnit(pane);
    await expect.element(backdrop).toBeVisible();
    expect(cardInterior(card), `${theme} feedback bounds over ${pane}`).toEqual(clip);
    expect(
      rgba(getComputedStyle(card).backgroundColor)[3],
      `${theme} opaque fill over ${pane}`,
    ).toBe(1);
    const paint = await capture(card, clip);
    corner.style.visibility = 'hidden';
    try {
      const center = document.elementFromPoint(
        (clip.left + clip.right) / 2,
        (clip.top + clip.bottom) / 2,
      );
      expect(backdrop.contains(center), `${pane} is under the feedback card`).toBe(true);
      return { paint, backdrop: await capture(card, clip) };
    } finally {
      corner.style.removeProperty('visibility');
    }
  }

  const overDocument = await captureOver('editor');

  await page.viewport(700, window.innerHeight);
  await paneButton('Terminal').click();
  const terminal = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(terminal).toBeVisible();
  await expect.element(note).not.toBeVisible();
  const overTerminal = await captureOver('terminal');

  await paneButton('Agents').click();
  await expect
    .element(page.getByRole('textbox', { name: 'Message Codex', exact: true }))
    .toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  const overChat = await captureOver('agents');

  for (const [name, other] of [
    ['terminal', overTerminal],
    ['chat', overChat],
  ] as const) {
    expectBackdropMasked(overDocument, other, band, clip, `${theme} feedback over ${name}`);
  }
}
