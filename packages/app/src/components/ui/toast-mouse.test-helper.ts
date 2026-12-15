import { assert, expect } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';

export async function dragHorizontally(
  target: Element,
  startX: number,
  endX: number,
  y: number,
  afterMove?: () => void,
) {
  expect(document.elementFromPoint(startX, y)).toBe(target);
  const frame = window.frameElement?.getBoundingClientRect();
  const offsetX = frame?.left ?? 0;
  const point = { x: offsetX + startX, y: (frame?.top ?? 0) + y };
  const mouse = cdp();
  let x = startX;
  await mouse.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  let pressedTarget: EventTarget | null = null;
  target.addEventListener(
    'pointerdown',
    (event) => {
      if (event.isTrusted && event instanceof PointerEvent && event.pointerType === 'mouse')
        pressedTarget = event.target;
    },
    { once: true, capture: true },
  );
  await mouse.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    ...point,
    button: 'left',
    clickCount: 1,
  });
  try {
    expect(pressedTarget, 'trusted pointer press landed at the drag origin').toBe(target);
    const steps = Math.ceil(Math.abs(endX - startX) / 2);
    for (let step = 1; step <= steps; step++) {
      x = startX + ((endX - startX) * step) / steps;
      await mouse.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: offsetX + x,
        y: point.y,
        button: 'left',
        buttons: 1,
      });
      await new Promise(requestAnimationFrame);
      afterMove?.();
    }
  } finally {
    await mouse.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: offsetX + x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });
  }
}

export async function expectWordCopiesInPlace(card: Element, target: Element, word: string) {
  await document.fonts.ready;
  await page.elementLocator(target).hover();
  const text = target.firstChild;
  assert(text instanceof Text);
  const start = text.data.indexOf(word);
  expect(start).toBeGreaterThanOrEqual(0);
  const range = new Range();
  range.setStart(text, start);
  range.setEnd(text, start + word.length);
  const box = range.getBoundingClientRect();
  const before = card.getBoundingClientRect().toJSON();
  const checkBounds = () => expect(card.getBoundingClientRect().toJSON()).toEqual(before);
  await commands.writeSystemClipboard('Previously copied text');
  await dragHorizontally(
    target,
    box.left + 1,
    box.right - 1,
    box.top + box.height / 2,
    checkBounds,
  );
  checkBounds();
  expect(String(window.getSelection())).toBe(word);
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  expect((await commands.readSystemClipboard()).text).toBe(word);
  expect(card).toBeVisible();
}

export async function dragFromPadding(card: Element) {
  const box = card.getBoundingClientRect();
  const x = box.left + 5;
  await dragHorizontally(card, x, x + 80, box.top + box.height / 2);
}

export async function dragFromBlankTitle(title: Element) {
  const range = new Range();
  range.selectNodeContents(title);
  const lastLine = Array.from(range.getClientRects()).at(-1);
  assert(lastLine);
  const x = lastLine.right + 3;
  expect(x).toBeLessThan(title.getBoundingClientRect().right);
  const endX = x + 80 < innerWidth ? x + 80 : x - 80;
  await dragHorizontally(title, x, endX, lastLine.top + lastLine.height / 2);
}
