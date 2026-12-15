import { expect } from 'vitest';
import { cdp } from 'vitest/browser';

export async function swipeNotice(card: HTMLElement, origin: 'text' | 'padding') {
  const range = new Range();
  const title = card.querySelector('h2');
  if (!title) throw new Error('Missing toast title');
  range.selectNodeContents(title);
  const box = origin === 'text' ? range.getClientRects()[0] : card.getBoundingClientRect();
  if (!box) throw new Error('Missing toast bounds');
  const left = box.left + 3;
  const top = box.top + box.height / 2;
  const hit = document.elementFromPoint(left, top);
  expect(origin === 'text' ? title.contains(hit) : hit === card).toBe(true);
  const frame = window.frameElement?.getBoundingClientRect();
  const x = left + (frame?.left ?? 0);
  const y = top + (frame?.top ?? 0);
  const input = cdp();
  let touched = false;
  card.addEventListener(
    'pointerdown',
    (event) => {
      touched = event.isTrusted && event.pointerType === 'touch' && event.target === hit;
    },
    { once: true, capture: true },
  );
  await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  try {
    expect(touched).toBe(true);
    for (const dx of [12, 40, 90]) {
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + dx, y }],
      });
      await new Promise(requestAnimationFrame);
    }
  } finally {
    await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
}

export async function expectNoticeSurvivesSwipes(card: HTMLElement) {
  for (const origin of ['text', 'padding'] as const) {
    await swipeNotice(card, origin);
    expect(card, `notice after swipe from ${origin}`).toBeInTheDocument();
    expect(card, `notice after swipe from ${origin}`).not.toHaveAttribute('data-ending-style');
  }
}
