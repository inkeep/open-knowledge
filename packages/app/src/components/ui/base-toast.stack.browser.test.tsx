import { act } from '@testing-library/react';
import { useState } from 'react';
import { assert, expect, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { HeaderBanner } from '@/components/HeaderBanner';
import { type ToastId, toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Button } from './base-button';
import { BaseToaster } from './base-toast';
import { expectToastExpiresIn } from './base-toast.test-helper';

const tray = page.getByRole('region', { name: 'Notifications', exact: true });

function hitCenter(element: Element) {
  const box = element.getBoundingClientRect();
  return element.contains(
    document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2),
  );
}

async function settle(region: Element) {
  await new Promise(requestAnimationFrame);
  await Promise.allSettled(
    region.getAnimations({ subtree: true }).map((animation) => animation.finished),
  );
  await new Promise(requestAnimationFrame);
}

test.for(['no-preference', 'reduce'] as const)(
  'only the edges of notices older than the third show at rest with motion preference %s',
  async (motion, { onTestFinished }) => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: motion }],
    });
    expect(matchMedia(`(prefers-reduced-motion: ${motion})`).matches).toBe(true);
    await commands.parkPointerOutsideViewport();
    await act(async () => renderWithI18n(<BaseToaster />));
    await document.fonts.ready;
    const region = tray.element();
    const motionEvents: string[] = [];
    const record = (e: Event) => motionEvents.push(e.type);
    region.addEventListener('transitionrun', record);
    region.addEventListener('animationstart', record);
    const arrivals: ToastId[] = [];
    const cards: Element[] = [];
    const checkStack = () => {
      expect(tray.element().matches(':hover, :focus-within')).toBe(false);
      for (const [index, card] of cards.entries()) {
        const body = card.querySelector('p');
        assert(body);
        const box = card.getBoundingClientRect();
        const text = new Range();
        text.selectNodeContents(body);
        const lines = Array.from(text.getClientRects());
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(
            body.contains(
              document.elementFromPoint(line.left + line.width / 2, line.top + line.height / 2),
            ),
          ).toBe(index < 3);
        }
        if (index > 0) {
          const newer = cards[index - 1].getBoundingClientRect();
          if (index < 3) expect(newer.top - box.bottom).toBeCloseTo(14, 0);
          else {
            expect(box.top).toBeLessThan(newer.top);
            expect(box.bottom).toBeGreaterThan(newer.top);
          }
        }
      }
    };
    for (const [index, title] of [
      'Field notes',
      'Survey',
      'Sketch',
      'Photos',
      'Review',
    ].entries()) {
      const id = await act(async () =>
        toast.show({
          title,
          description: <p>{'Notes from the survey. '.repeat(index + 1)}</p>,
          lifetime: { kind: 'until-closed' },
        }),
      );
      arrivals.push(id);
      cards.unshift(tray.getByRole('dialog', { name: title }).element());
      await settle(region);
      checkStack();
    }
    const close = tray
      .getByRole('dialog', { name: 'Review' })
      .getByRole('button', { name: 'Close toast' });
    await close.hover();
    await settle(region);
    const oldestBody = cards.at(-1)?.querySelector('p');
    assert(oldestBody);
    expect(hitCenter(oldestBody)).toBe(true);
    await commands.parkPointerOutsideViewport();
    await settle(region);
    checkStack();
    for (const id of arrivals.slice(-2).reverse()) {
      act(() => toast.clear(id));
      const removed = cards.shift();
      assert(removed);
      await expect.poll(() => removed.isConnected).toBe(false);
      await settle(region);
      checkStack();
    }
    expect(motionEvents.length > 0).toBe(motion === 'no-preference');
  },
);

const newer = ['Map saved', 'Notes synced', 'Changes uploaded', 'Review ready'];

function BannerAndTray({ latest }: { latest: boolean }) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <Button>Editor</Button>
      {opened && <h1>Connection details</h1>}
      <HeaderBanner
        severity="warning"
        detail="Check your connection."
        actions={<Button onClick={() => setOpened(true)}>View connection</Button>}
      >
        Connection paused
      </HeaderBanner>
      {latest && (
        <HeaderBanner
          severity="info"
          detail="Review the field survey."
          actions={<Button>Review</Button>}
        >
          Review ready
        </HeaderBanner>
      )}
      <BaseToaster />
    </>
  );
}

async function fillTray() {
  const host = await act(async () => renderWithI18n(<BannerAndTray latest={false} />));
  await expect.element(tray.getByRole('button', { name: 'View connection' })).toBeVisible();
  await act(async () => {
    for (const title of newer.slice(0, -1))
      toast.show({
        title,
        description: 'Changes to the field survey are available in your workspace. '.repeat(3),
        lifetime: { kind: 'until-closed' },
      });
    host.rerender(<BannerAndTray latest />);
  });
  await expect.element(tray.getByRole('button', { name: 'Review', exact: true })).toBeVisible();
  await document.fonts.ready;
}

test.for(['hover', 'keyboard'])(
  '%s reveals a protected banner and its action above the newer notices',
  async (input, { onTestFinished }) => {
    const [width, height] = [innerWidth, innerHeight];
    onTestFinished(() => page.viewport(width, height));
    await page.viewport(720, 480);
    await commands.parkPointerOutsideViewport();
    await fillTray();
    const action = tray.getByRole('button', { name: 'View connection' });
    expect(hitCenter(action.element())).toBe(false);
    const open = () =>
      tray
        .getByRole('dialog', { name: 'Connection paused', includeHidden: true })
        .element()
        .getBoundingClientRect().bottom <=
      tray
        .getByRole('dialog', { name: 'Map saved', includeHidden: true })
        .element()
        .getBoundingClientRect().top;
    if (input === 'hover') {
      const review = tray.getByRole('button', { name: 'Review', exact: true });
      await review.hover();
      await expect.poll(open).toBe(true);
      expect(action.element().getBoundingClientRect().top).toBeLessThan(
        tray.element().getBoundingClientRect().top,
      );
      await userEvent.wheel(review, { delta: { y: -480 } });
      await expect.poll(() => hitCenter(action.element())).toBe(true);
      await action.click();
    } else {
      await page.getByRole('button', { name: 'Editor' }).click();
      await userEvent.keyboard('{F6}');
      await expect.element(tray).toHaveFocus();
      await expect.poll(open).toBe(true);
      const pausedCopy = tray
        .getByRole('dialog', { name: 'Connection paused' })
        .getByRole('button', { name: 'Copy message' })
        .element();
      const stops = tray
        .getByRole('dialog')
        .elements()
        .flatMap((card) => page.elementLocator(card).getByRole('button').elements());
      expect(stops).toContain(pausedCopy);
      for (const card of tray.getByRole('dialog').elements()) {
        await userEvent.tab();
        expect(card).toHaveFocus();
        for (const control of page.elementLocator(card).getByRole('button').elements()) {
          await userEvent.tab();
          expect(control).toHaveFocus();
        }
      }
      expect(action.element()).toHaveFocus();
      expect(hitCenter(action.element())).toBe(true);
      await userEvent.keyboard('{Enter}');
    }
    expect(tray.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    await expect.element(page.getByRole('heading', { name: 'Connection details' })).toBeVisible();
    for (const title of newer)
      expect(tray.getByRole('dialog', { name: title }).element()).toBeInTheDocument();
  },
);

function touchPoint(element: Element, box = element.getBoundingClientRect()) {
  const frame = window.frameElement?.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  expect(
    element.contains(hit),
    `touch on ${element.textContent} at ${JSON.stringify(box.toJSON())} hits ${hit?.outerHTML.slice(0, 180)}`,
  ).toBe(true);
  return {
    x: box.left + box.width / 2 + (frame?.left ?? 0),
    y: box.top + box.height / 2 + (frame?.top ?? 0),
  };
}

async function tap(element: Element, box = element.getBoundingClientRect()) {
  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [touchPoint(element, box)],
  });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('tapping the edge pauses the clock while a vertical pan reaches the oldest action', async ({
  onTestFinished,
}) => {
  const [width, height] = [innerWidth, innerHeight];
  onTestFinished(() => page.viewport(width, height));
  await page.viewport(720, 480);
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(navigator.maxTouchPoints).toBeGreaterThan(0);
  expect(matchMedia('(hover: none)').matches).toBe(true);
  await fillTray();
  const editor = page.getByRole('button', { name: 'Editor' }).element();
  editor.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => toast.show({ title: 'Upload complete' }));
  const finite = tray.getByRole('dialog', { name: 'Upload complete' });
  await act(() => vi.advanceTimersByTimeAsync(1000));
  const show = tray.getByRole('button', { name: 'Show earlier notifications' });
  expect(show.elements()).toHaveLength(1);
  const third = tray
    .getByRole('dialog', { name: 'Changes uploaded' })
    .element()
    .getBoundingClientRect();
  const lip = new DOMRect(third.left + 25, third.top - 3, 2, 2);
  await tap(show.element(), lip);
  const collapse = tray.getByRole('button', { name: 'Collapse notifications' });
  await expect.element(collapse).toHaveAttribute('aria-expanded', 'true');
  expect(editor).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(finite.element()).not.toHaveAttribute('data-ending-style');
  await tap(collapse.element());
  await expect.element(show).toHaveAttribute('aria-expanded', 'false');
  await act(() => vi.advanceTimersByTimeAsync(500));
  await tap(show.element());
  await expect.element(collapse).toHaveAttribute('aria-expanded', 'true');

  const stack = document.querySelector<HTMLElement>('[data-slot="toast-stack"]');
  assert(stack);
  expect(stack.scrollHeight).toBeGreaterThan(stack.clientHeight);
  const oldest = tray.getByRole('button', { name: 'View connection' });
  expect(hitCenter(oldest.element())).toBe(false);
  const grip = tray.getByRole('dialog', { name: 'Notes synced' }).element();
  const stackTop = stack.getBoundingClientRect().top;
  const gripBox = grip.getBoundingClientRect();
  const peek = new DOMRect(gripBox.left, stackTop, gripBox.width, gripBox.bottom - stackTop);
  const point = touchPoint(grip, peek);
  const travelToBottom = innerHeight - 1 - (peek.top + peek.height / 2);
  const start = stack.scrollTop;
  let scrollEnded = false;
  stack.addEventListener(
    'scrollend',
    () => {
      scrollEnded = true;
    },
    { once: true },
  );
  let trusted = false;
  grip.addEventListener(
    'pointerdown',
    (event) => {
      trusted = event instanceof PointerEvent && event.isTrusted && event.pointerType === 'touch';
    },
    { once: true },
  );
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  try {
    expect(trusted).toBe(true);
    const steps = 32;
    for (let step = 1; step <= steps; step++) {
      const easedOut = 1 - (1 - step / steps) ** 3;
      await cdp().send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: point.x, y: point.y + travelToBottom * easedOut }],
      });
      await new Promise(requestAnimationFrame);
    }
    await expect
      .poll(() => hitCenter(oldest.element()), {
        message: `oldest action under the resting finger after a ${Math.round(travelToBottom)}px pan`,
      })
      .toBe(true);
  } finally {
    await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await expect.poll(() => stack.scrollTop).toBeLessThan(start);
  await expect.poll(() => scrollEnded).toBe(true);
  expect(
    hitCenter(oldest.element()),
    `oldest action after scrolling ${start - stack.scrollTop}px`,
  ).toBe(true);
  await tap(oldest.element());
  await expect.element(page.getByRole('heading', { name: 'Connection details' })).toBeVisible();
  for (const name of [...newer, 'Upload complete'])
    expect(tray.getByRole('dialog', { name }).element()).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  await tap(editor);
  await expect.element(show).toHaveAttribute('aria-expanded', 'false');
  await expectToastExpiresIn(finite, 2500);
});

test('a touch reader keeps the remaining time when the owner clears the fourth notice', async ({
  onTestFinished,
}) => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(hover: none)').matches).toBe(true);
  await act(async () =>
    renderWithI18n(
      <>
        <Button>Editor</Button>
        <BaseToaster />
      </>,
    ),
  );
  const editor = page.getByRole('button', { name: 'Editor' }).element();
  editor.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => {
    for (const title of ['Uploading', 'Review ready']) {
      toast.show({ title, lifetime: { kind: 'until-closed' } });
    }
    toast.show({ title: 'Changes saved' });
  });
  const finite = tray.getByRole('dialog', { name: 'Changes saved' });
  expect(finite.element()).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  const id = await act(async () =>
    toast.show({ title: 'Connecting', lifetime: { kind: 'until-cleared' } }),
  );
  const connecting = tray.getByRole('dialog', { name: 'Connecting' }).element();
  await tap(tray.getByRole('button', { name: 'Show earlier notifications' }).element());
  const collapse = tray.getByRole('button', { name: 'Collapse notifications' });
  await expect.element(collapse).toHaveAttribute('aria-expanded', 'true');
  expect(editor).toHaveFocus();
  act(() => toast.clear(id));
  await expect.poll(() => connecting.isConnected).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(finite.element()).not.toHaveAttribute('data-ending-style');
  await tap(collapse.element());
  expect(collapse.elements()).toHaveLength(0);
  await expectToastExpiresIn(finite, 3000);
});
